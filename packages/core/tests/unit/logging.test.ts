import { afterEach, describe, expect, it, vi } from "vitest";
import { logAuthEvent } from "../../src/index.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

function captureLogs(): string[] {
  const entries: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    entries.push(args.map(String).join(" "));
  });
  return entries;
}

describe("auth structured logging (unit)", () => {
  it("writes a single JSON line with service, event and allowed fields", () => {
    const entries = captureLogs();
    logAuthEvent("auth_login_failed", {
      reason: "invalid_credentials",
      attempts: 3,
      rateLimited: false,
      note: null,
      omitted: undefined,
    });
    expect(entries).toHaveLength(1);
    const parsed = JSON.parse(entries[0] ?? "{}") as Record<string, unknown>;
    expect(parsed).toEqual({
      service: "stalcraft-auth",
      event: "auth_login_failed",
      reason: "invalid_credentials",
      attempts: 3,
      rateLimited: false,
      note: null,
    });
  });

  it("drops forbidden keys defensively even when passed by mistake", () => {
    const entries = captureLogs();
    logAuthEvent("auth_login_failed", {
      reason: "invalid_credentials",
      password: "super-secret-password",
      token: "super-secret-token",
      sessionToken: "another-secret",
      passwordHash: "$argon2id$secret",
      secret: "raw-secret",
      cookie: "stalcraft_session=abc",
      authorization: "Bearer abc",
      userPassword: "nested",
    });
    expect(entries).toHaveLength(1);
    const line = entries[0] ?? "";
    expect(line).toContain("invalid_credentials");
    for (const forbidden of [
      "super-secret-password",
      "super-secret-token",
      "another-secret",
      "$argon2id$secret",
      "raw-secret",
      "stalcraft_session",
      "Bearer",
      "nested",
      '"password"',
      '"token"',
      '"secret"',
      '"cookie"',
      '"authorization"',
    ]) {
      expect(line).not.toContain(forbidden);
    }
  });

  it("truncates long string fields to 120 characters and keeps the output valid JSON", () => {
    const entries = captureLogs();
    logAuthEvent("auth_internal_error", {
      reason: "x".repeat(500),
      accountId: "account-1",
    });
    const line = entries[0] ?? "";
    expect(() => JSON.parse(line)).not.toThrow();
    const parsed = JSON.parse(line) as { reason: string; accountId: string };
    expect(parsed.reason).toHaveLength(120);
    expect(parsed.accountId).toBe("account-1");
  });

  it("works without fields", () => {
    const entries = captureLogs();
    logAuthEvent("auth_logout");
    expect(entries).toHaveLength(1);
    expect(JSON.parse(entries[0] ?? "{}")).toEqual({
      service: "stalcraft-auth",
      event: "auth_logout",
    });
  });
});
