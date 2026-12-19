import { describe, expect, it } from "vitest";
import { LOGIN_ERROR_MESSAGES, resolveLoginErrorMessage } from "../../lib/login-errors.ts";

describe("login page error message resolution (unit)", () => {
  it("maps every allow-listed error code to its user-facing message", () => {
    expect(resolveLoginErrorMessage("invalid")).toBe(LOGIN_ERROR_MESSAGES.invalid);
    expect(resolveLoginErrorMessage("rate_limited")).toBe(LOGIN_ERROR_MESSAGES.rate_limited);
    expect(resolveLoginErrorMessage("csrf")).toBe(LOGIN_ERROR_MESSAGES.csrf);
    expect(resolveLoginErrorMessage("internal")).toBe(LOGIN_ERROR_MESSAGES.internal);
    expect(Object.keys(LOGIN_ERROR_MESSAGES).sort()).toEqual([
      "csrf",
      "internal",
      "invalid",
      "rate_limited",
    ]);
  });

  it("never resolves prototype-chain keys or arbitrary values", () => {
    for (const unsafe of [
      "__proto__",
      "constructor",
      "prototype",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "isPrototypeOf",
      "__defineGetter__",
      "INVALID",
      "invalid ",
      "",
    ]) {
      expect(resolveLoginErrorMessage(unsafe), `expected null for ${JSON.stringify(unsafe)}`).toBe(
        null,
      );
    }
    expect(resolveLoginErrorMessage(undefined)).toBeNull();
    expect(resolveLoginErrorMessage(null)).toBeNull();
    expect(resolveLoginErrorMessage(["invalid"])).toBeNull();
    expect(resolveLoginErrorMessage(123)).toBeNull();
    expect(resolveLoginErrorMessage({})).toBeNull();
  });

  it("keeps the error map immutable and free of inherited lookups", () => {
    expect(Object.isFrozen(LOGIN_ERROR_MESSAGES)).toBe(true);
    expect(Object.getPrototypeOf(LOGIN_ERROR_MESSAGES)).toBe(Object.prototype);
    expect(Object.hasOwn(LOGIN_ERROR_MESSAGES, "constructor")).toBe(false);
  });
});
