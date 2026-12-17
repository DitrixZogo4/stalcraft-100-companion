import { describe, expect, it } from "vitest";
import {
  bootstrapOwnerInputSchema,
  emailSchema,
  loginInputSchema,
  passwordSchema,
} from "../../src/index.ts";

describe("auth validation schemas (unit)", () => {
  describe("emailSchema", () => {
    it("trims whitespace and lowercases valid emails", () => {
      expect(emailSchema.parse("  Owner@Example.INVALID  ")).toBe("owner@example.invalid");
      expect(emailSchema.parse("USER+tag@sub.example.org")).toBe("user+tag@sub.example.org");
    });

    it("rejects malformed emails", () => {
      for (const invalid of [
        "",
        "   ",
        "plainaddress",
        "user@",
        "@example.com",
        "user@localhost",
        "user name@example.com",
        "user@example .com",
        "user@@example.com",
        `${"a".repeat(245)}@example.com`,
      ]) {
        expect(emailSchema.safeParse(invalid).success, `expected invalid: ${invalid}`).toBe(false);
      }
    });

    it("rejects non-string values", () => {
      for (const invalid of [null, undefined, 42, {}, []]) {
        expect(emailSchema.safeParse(invalid).success).toBe(false);
      }
    });
  });

  describe("passwordSchema", () => {
    it("accepts passwords between the minimum and maximum length boundaries", () => {
      expect(passwordSchema.parse("a".repeat(12))).toBe("a".repeat(12));
      expect(passwordSchema.parse("a".repeat(1024))).toBe("a".repeat(1024));
    });

    it("rejects passwords shorter than 12 or longer than 1024 characters", () => {
      expect(passwordSchema.safeParse("a".repeat(11)).success).toBe(false);
      expect(passwordSchema.safeParse("").success).toBe(false);
      expect(passwordSchema.safeParse("a".repeat(1025)).success).toBe(false);
      expect(passwordSchema.safeParse(123456789012).success).toBe(false);
    });
  });

  describe("bootstrapOwnerInputSchema", () => {
    it("normalizes email and displayName and allows omitting displayName", () => {
      const withName = bootstrapOwnerInputSchema.parse({
        email: " Owner@Example.INVALID ",
        password: "Correct-Horse-Battery-Staple-1",
        displayName: "  Владелец  ",
      });
      expect(withName).toEqual({
        email: "owner@example.invalid",
        password: "Correct-Horse-Battery-Staple-1",
        displayName: "Владелец",
      });

      const withoutName = bootstrapOwnerInputSchema.parse({
        email: "owner@example.invalid",
        password: "Correct-Horse-Battery-Staple-1",
      });
      expect(withoutName.displayName).toBeUndefined();
    });

    it("rejects empty or too long displayName and invalid credentials", () => {
      const base = {
        email: "owner@example.invalid",
        password: "Correct-Horse-Battery-Staple-1",
      };
      expect(bootstrapOwnerInputSchema.safeParse({ ...base, displayName: "" }).success).toBe(false);
      expect(bootstrapOwnerInputSchema.safeParse({ ...base, displayName: "   " }).success).toBe(
        false,
      );
      expect(
        bootstrapOwnerInputSchema.safeParse({ ...base, displayName: "x".repeat(101) }).success,
      ).toBe(false);
      expect(
        bootstrapOwnerInputSchema.safeParse({ ...base, displayName: "x".repeat(100) }).success,
      ).toBe(true);
      expect(bootstrapOwnerInputSchema.safeParse({ ...base, password: "short" }).success).toBe(
        false,
      );
      expect(bootstrapOwnerInputSchema.safeParse({ ...base, email: "bad" }).success).toBe(false);
      expect(bootstrapOwnerInputSchema.safeParse({ email: base.email }).success).toBe(false);
    });
  });

  describe("loginInputSchema", () => {
    it("accepts a normalized email with any non-empty password up to the maximum length", () => {
      const parsed = loginInputSchema.parse({
        email: " Owner@Example.INVALID ",
        password: "x",
      });
      expect(parsed).toEqual({ email: "owner@example.invalid", password: "x" });
      expect(
        loginInputSchema.safeParse({ email: "owner@example.invalid", password: "x".repeat(1024) })
          .success,
      ).toBe(true);
    });

    it("rejects empty or oversized passwords and invalid emails", () => {
      expect(
        loginInputSchema.safeParse({ email: "owner@example.invalid", password: "" }).success,
      ).toBe(false);
      expect(
        loginInputSchema.safeParse({ email: "owner@example.invalid", password: "x".repeat(1025) })
          .success,
      ).toBe(false);
      expect(loginInputSchema.safeParse({ email: "not-an-email", password: "x" }).success).toBe(
        false,
      );
      expect(loginInputSchema.safeParse({ email: "owner@example.invalid" }).success).toBe(false);
    });
  });
});
