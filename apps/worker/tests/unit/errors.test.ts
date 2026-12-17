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

describe("sanitizeErrorMessage compound secret keys", () => {
  const compoundKeys: ReadonlyArray<readonly [string, string]> = [
    ["AUTH_SECRET", "auth-secret-value-01"],
    ["access_token", "access-token-value-02"],
    ["refresh_token", "refresh-token-value-03"],
    ["client_secret", "client-secret-value-04"],
    ["sessionToken", "session-token-value-05"],
    ["authorization", "authorization-value-06"],
    ["api_key", "api-key-value-07"],
    ["password", "password-value-08"],
    ["token", "token-value-09"],
    ["secret", "secret-value-10"],
  ];

  for (const [key, secret] of compoundKeys) {
    it(`masks ${key} in KEY=value, KEY: value and JSON forms`, () => {
      const variants = [
        `${key}=${secret}`,
        `${key}: ${secret}`,
        `${key} = ${secret}`,
        JSON.stringify({ [key]: secret }),
        JSON.stringify({ nested: { deeper: { [key]: secret } } }),
      ];
      for (const variant of variants) {
        const sanitized = sanitizeErrorMessage(new Error(`request failed ${variant} retry later`));
        expect(sanitized).not.toContain(secret);
        expect(sanitized).toContain("request failed");
        expect(sanitized).toContain("retry later");
      }
    });
  }

  it("masks multiple nested JSON secret fields and keeps diagnostics", () => {
    const error = Object.assign(
      new Error(
        JSON.stringify({
          level: "error",
          config: {
            AUTH_SECRET: "nested-auth-secret-11",
            database: { password: "nested-password-12" },
            oauth: {
              client_secret: "nested-client-secret-13",
              access_token: "nested-access-token-14",
              refresh_token: "nested-refresh-token-15",
            },
          },
          sessionToken: "nested-session-token-16",
          authorization: "Bearer nested-bearer-token-17",
          api_key: "nested-api-key-18",
        }),
      ),
      { code: "28P01" },
    );
    const sanitized = sanitizeErrorMessage(error);
    for (const secret of [
      "nested-auth-secret-11",
      "nested-password-12",
      "nested-client-secret-13",
      "nested-access-token-14",
      "nested-refresh-token-15",
      "nested-session-token-16",
      "nested-bearer-token-17",
      "nested-api-key-18",
    ]) {
      expect(sanitized).not.toContain(secret);
    }
    expect(sanitized).toContain("Error [28P01]");
    expect(sanitized).toContain("AUTH_SECRET");
    expect(sanitized).toContain("client_secret");
    expect(sanitized).toContain("Bearer ***");
    expect(sanitized).toContain("level");
  });

  it("masks quoted values with spaces, Basic auth, query parameters and connection strings", () => {
    const error = new Error(
      "failed AUTH_SECRET=\"auth secret with spaces\" client_secret: 'client secret' " +
        "Authorization: Basic dXNlcjpwYXNz " +
        "https://example.invalid/cb?access_token=query-access-secret&refresh_token=query-refresh-secret&api_key=query-api-secret&ok=1 " +
        "postgresql://stalcraft:db-password-secret@postgres:5432/stalcraft?sslmode=disable",
    );
    const sanitized = sanitizeErrorMessage(error);
    for (const secret of [
      "auth secret with spaces",
      "client secret",
      "dXNlcjpwYXNz",
      "query-access-secret",
      "query-refresh-secret",
      "query-api-secret",
      "db-password-secret",
    ]) {
      expect(sanitized).not.toContain(secret);
    }
    expect(sanitized).toContain("AUTH_SECRET");
    expect(sanitized).toContain("client_secret");
    expect(sanitized).toContain("Basic ***");
    expect(sanitized).toContain("access_token=***");
    expect(sanitized).toContain("refresh_token=***");
    expect(sanitized).toContain("api_key=***");
    expect(sanitized).toContain("ok=1");
    expect(sanitized).toContain("postgresql://***@postgres:5432/stalcraft");
    expect(sanitized).toContain("failed");
  });

  it("keeps error name, SQLSTATE code and safe message parts for compound keys", () => {
    const error = Object.assign(
      new Error(
        "password authentication failed for user stalcraft (AUTH_SECRET=top-secret-value access_token: access-secret-value)",
      ),
      { code: "28P01" },
    );
    const sanitized = sanitizeErrorMessage(error);
    expect(sanitized).toContain("Error [28P01]");
    expect(sanitized).toContain("password authentication failed for user stalcraft");
    expect(sanitized).not.toContain("top-secret-value");
    expect(sanitized).not.toContain("access-secret-value");
  });
});
