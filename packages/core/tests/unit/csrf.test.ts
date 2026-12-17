import { describe, expect, it } from "vitest";
import {
  AuthConfigurationError,
  createCsrfToken,
  getAuthSecret,
  verifyCsrfToken,
} from "../../src/index.ts";

const TEST_AUTH_SECRET = "test-auth-secret-0123456789-abcdefghijklmnopqrstuvwxyz";
const OTHER_SECRET = "another-secret-0123456789-abcdefghijklmnop";
const NOW = new Date("2026-12-16T12:00:00Z");

describe("CSRF tokens (unit)", () => {
  it("creates a signed token that verifies before expiry", () => {
    const token = createCsrfToken(TEST_AUTH_SECRET, { now: NOW, ttlSeconds: 600 });
    expect(token.split(".")).toHaveLength(3);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, token, NOW)).toBe(true);
    // Still valid one second before the expiry boundary.
    expect(verifyCsrfToken(TEST_AUTH_SECRET, token, new Date(NOW.getTime() + 599_000))).toBe(true);
    // Expired at and after the expiry second.
    expect(verifyCsrfToken(TEST_AUTH_SECRET, token, new Date(NOW.getTime() + 600_000))).toBe(false);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, token, new Date(NOW.getTime() + 601_000))).toBe(false);
  });

  it("uses the default TTL when none is provided and produces unique nonces", () => {
    const first = createCsrfToken(TEST_AUTH_SECRET, { now: NOW });
    const second = createCsrfToken(TEST_AUTH_SECRET, { now: NOW });
    expect(first).not.toBe(second);
    expect(first.split(".")[1]).not.toBe(second.split(".")[1]);
    const expiresAt = Number(first.split(".")[0]);
    expect(expiresAt).toBe(Math.floor(NOW.getTime() / 1000) + 12 * 60 * 60);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, first, NOW)).toBe(true);
  });

  it("rejects tokens signed with another secret or with tampered parts", () => {
    const token = createCsrfToken(TEST_AUTH_SECRET, { now: NOW, ttlSeconds: 600 });
    const [expires, nonce, signature] = token.split(".");
    expect(verifyCsrfToken(OTHER_SECRET, token, NOW)).toBe(false);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, `${expires}.${nonce}.tampered`, NOW)).toBe(false);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, `${expires}.${nonce}.`, NOW)).toBe(false);
    // Extending the expiry invalidates the HMAC signature.
    const extended = String(Number(expires) + 3600);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, `${extended}.${nonce}.${signature}`, NOW)).toBe(false);
    // Replacing the nonce invalidates the HMAC signature.
    const otherNonce = "A".repeat(nonce?.length ?? 24);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, `${expires}.${otherNonce}.${signature}`, NOW)).toBe(
      false,
    );
    // Swapping the signature of another valid token is rejected.
    const second = createCsrfToken(TEST_AUTH_SECRET, { now: NOW, ttlSeconds: 600 });
    const secondSignature = second.split(".")[2];
    expect(verifyCsrfToken(TEST_AUTH_SECRET, `${expires}.${nonce}.${secondSignature}`, NOW)).toBe(
      false,
    );
  });

  it("rejects malformed, empty, oversized and non-string tokens", () => {
    expect(verifyCsrfToken(TEST_AUTH_SECRET, "", NOW)).toBe(false);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, null, NOW)).toBe(false);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, undefined, NOW)).toBe(false);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, "a.b", NOW)).toBe(false);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, "a.b.c.d", NOW)).toBe(false);
    expect(verifyCsrfToken(TEST_AUTH_SECRET, "notanumber.abcdefghijklmnopqrstuv.signature", NOW)).toBe(
      false,
    );
    expect(verifyCsrfToken(TEST_AUTH_SECRET, "1.2.3", NOW)).toBe(false);
    expect(
      verifyCsrfToken(TEST_AUTH_SECRET, `${Math.floor(NOW.getTime() / 1000) + 600}.short.sig`, NOW),
    ).toBe(false);
    const token = createCsrfToken(TEST_AUTH_SECRET, { now: NOW, ttlSeconds: 600 });
    expect(verifyCsrfToken(TEST_AUTH_SECRET, `${token}${"x".repeat(600)}`, NOW)).toBe(false);
  });

  it("returns the configured AUTH_SECRET and fails closed when it is missing or too short", () => {
    expect(getAuthSecret({ AUTH_SECRET: TEST_AUTH_SECRET })).toBe(TEST_AUTH_SECRET);
    expect(getAuthSecret({ AUTH_SECRET: `  ${TEST_AUTH_SECRET}  ` })).toBe(TEST_AUTH_SECRET);
    // Exactly 32 bytes is accepted; 31 bytes is rejected.
    expect(getAuthSecret({ AUTH_SECRET: "a".repeat(32) })).toBe("a".repeat(32));
    expect(() => getAuthSecret({ AUTH_SECRET: "a".repeat(31) })).toThrow(AuthConfigurationError);
    expect(() => getAuthSecret({})).toThrow(/AUTH_SECRET/);
    expect(() => getAuthSecret({ AUTH_SECRET: "" })).toThrow(/AUTH_SECRET/);
    expect(() => getAuthSecret({ AUTH_SECRET: "   " })).toThrow(/AUTH_SECRET/);
    expect(() => getAuthSecret({ AUTH_SECRET: "too-short" })).toThrow(/AUTH_SECRET/);
    // Byte length, not character length, is checked (Cyrillic "я" is 2 bytes in UTF-8).
    expect(() => getAuthSecret({ AUTH_SECRET: "я".repeat(15) })).toThrow(AuthConfigurationError);
    expect(getAuthSecret({ AUTH_SECRET: "я".repeat(16) })).toBe("я".repeat(16));
  });
});
