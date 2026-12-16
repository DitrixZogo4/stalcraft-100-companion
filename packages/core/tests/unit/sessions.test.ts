import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateSessionToken, hashSessionToken } from "../../src/index.ts";

describe("session token helpers (unit)", () => {
  it("generates unique 256-bit base64url tokens", () => {
    const tokens = new Set<string>();
    for (let index = 0; index < 50; index += 1) {
      const token = generateSessionToken();
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(token).not.toContain("=");
      tokens.add(token);
    }
    expect(tokens.size).toBe(50);
  });

  it("hashes tokens deterministically with SHA-256 hex and never exposes the raw token", () => {
    const token = generateSessionToken();
    const hash = hashSessionToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(createHash("sha256").update(token, "utf8").digest("hex"));
    expect(hashSessionToken(token)).toBe(hash);
    expect(hash).not.toContain(token);
    expect(hashSessionToken(`${token}-other`)).not.toBe(hash);
  });
});
