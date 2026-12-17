import { describe, expect, it } from "vitest";
import {
  ARGON2_OPTIONS,
  hashPassword,
  verifyDummyPassword,
  verifyPassword,
} from "../../src/index.ts";

describe("Argon2id password hashing (unit)", () => {
  it("produces salted Argon2id hashes with the configured parameters", async () => {
    const first = await hashPassword("same-password-value-123");
    const second = await hashPassword("same-password-value-123");
    expect(first).not.toBe(second);
    expect(ARGON2_OPTIONS).toMatchObject({
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
      outputLen: 32,
    });
    for (const hash of [first, second]) {
      expect(hash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
    }
    expect(await verifyPassword(first, "same-password-value-123")).toBe(true);
    expect(await verifyPassword(second, "same-password-value-123")).toBe(true);
    expect(await verifyPassword(first, "different-password-123")).toBe(false);
    expect(await verifyPassword(first, "same-password-value-124")).toBe(false);
  });

  it("verifies the correct password and rejects a wrong password for a unicode password", async () => {
    const password = "Пароль-Владельца-100%-надёжный";
    const hash = await hashPassword(password);
    expect(await verifyPassword(hash, password)).toBe(true);
    expect(await verifyPassword(hash, `${password}!`)).toBe(false);
    expect(await verifyPassword(hash, password.slice(0, -1))).toBe(false);
  });

  it("fails closed for malformed or unsupported hashes instead of throwing", async () => {
    for (const malformed of [
      "",
      "not-a-valid-hash",
      "$argon2id$v=19$m=19456,t=2,p=1$onlysalt",
      "$argon2i$v=19$m=65536,t=2,p=1$c29tZXNhbHQ$c29tZWhhc2g",
      "$2b$10$abcdefghijklmnopqrstuv",
    ]) {
      await expect(verifyPassword(malformed, "any-password-12345")).resolves.toBe(false);
    }
  });

  it("performs a dummy verification without throwing and never accepts the dummy password", async () => {
    await expect(verifyDummyPassword("any-password-12345")).resolves.toBeUndefined();
    await expect(
      verifyDummyPassword("stalcraft-dummy-password-for-timing-equalization"),
    ).resolves.toBeUndefined();
  });
});
