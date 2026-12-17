import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALLOWED_TRUSTED_PROXY_IP_HEADERS,
  clearSessionCookieOptions,
  getClientIp,
  getTrustedProxyIpHeader,
  getUserAgent,
  isSameOrigin,
  sanitizeNextPath,
  sessionCookieOptions,
  TRUSTED_PROXY_IP_HEADER_ENV,
} from "../../lib/auth.ts";

const ORIGINAL_TRUSTED_HEADER = process.env[TRUSTED_PROXY_IP_HEADER_ENV];

afterEach(() => {
  if (ORIGINAL_TRUSTED_HEADER === undefined) {
    delete process.env[TRUSTED_PROXY_IP_HEADER_ENV];
  } else {
    process.env[TRUSTED_PROXY_IP_HEADER_ENV] = ORIGINAL_TRUSTED_HEADER;
  }
});

function request(url: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(url, { headers });
}

describe("web auth helpers (unit)", () => {
  describe("sanitizeNextPath", () => {
    it("keeps safe internal paths", () => {
      expect(sanitizeNextPath("/")).toBe("/");
      expect(sanitizeNextPath("/quests/1?tab=2")).toBe("/quests/1?tab=2");
      expect(sanitizeNextPath("/guide/v1.2/quest.1")).toBe("/guide/v1.2/quest.1");
      const longPath = `/${"a".repeat(511)}`;
      expect(longPath).toHaveLength(512);
      expect(sanitizeNextPath(longPath)).toBe(longPath);
    });

    it("rejects external, protocol-relative, backslash and control-character paths", () => {
      for (const unsafe of [
        null,
        undefined,
        "",
        "https://evil.example/",
        "//evil.example/path",
        "/\\evil.example",
        "/quests\\1",
        "/quests\n1",
        "/quests\u00001",
        `/${"a".repeat(512)}`,
        "relative/path",
      ]) {
        expect(sanitizeNextPath(unsafe), `expected "/" for ${JSON.stringify(unsafe)}`).toBe("/");
      }
    });
  });

  describe("isSameOrigin", () => {
    it("allows requests without an Origin header", () => {
      expect(isSameOrigin(request("http://example.test/api/auth/login"))).toBe(true);
    });

    it("allows matching origin/host (case-insensitive) and rejects foreign or malformed origins", () => {
      expect(
        isSameOrigin(
          request("http://example.test/api/auth/login", {
            host: "example.test",
            origin: "http://example.test",
          }),
        ),
      ).toBe(true);
      expect(
        isSameOrigin(
          request("http://example.test/api/auth/login", {
            host: "Example.TEST",
            origin: "http://example.test",
          }),
        ),
      ).toBe(true);
      expect(
        isSameOrigin(
          request("http://example.test:3107/api/auth/login", {
            host: "example.test:3107",
            origin: "http://example.test:3107",
          }),
        ),
      ).toBe(true);
      expect(
        isSameOrigin(
          request("http://example.test/api/auth/login", {
            host: "example.test",
            origin: "https://evil.example",
          }),
        ),
      ).toBe(false);
      expect(
        isSameOrigin(
          request("http://example.test/api/auth/login", {
            host: "example.test",
            origin: "http://example.test:8080",
          }),
        ),
      ).toBe(false);
      expect(
        isSameOrigin(
          request("http://example.test/api/auth/login", {
            host: "example.test",
            origin: "not a url",
          }),
        ),
      ).toBe(false);
    });
  });

  describe("trusted proxy IP header configuration", () => {
    it("accepts only the allow-listed single-value headers", () => {
      expect([...ALLOWED_TRUSTED_PROXY_IP_HEADERS]).toEqual(["x-real-ip", "cf-connecting-ip"]);
      const env = (value?: string): NodeJS.ProcessEnv => ({
        NODE_ENV: "test",
        ...(value === undefined ? {} : { AUTH_TRUSTED_PROXY_IP_HEADER: value }),
      });
      expect(getTrustedProxyIpHeader(env("x-real-ip"))).toBe("x-real-ip");
      expect(getTrustedProxyIpHeader(env("  CF-Connecting-IP  "))).toBe("cf-connecting-ip");
      // x-forwarded-for is a comma-separated list and is never trusted.
      expect(getTrustedProxyIpHeader(env("x-forwarded-for"))).toBeNull();
      expect(getTrustedProxyIpHeader(env("x-custom-ip"))).toBeNull();
      expect(getTrustedProxyIpHeader(env())).toBeNull();
      expect(getTrustedProxyIpHeader(env("   "))).toBeNull();
    });
  });

  describe("getClientIp", () => {
    it("returns null when no trusted proxy header is configured, ignoring client headers", () => {
      delete process.env[TRUSTED_PROXY_IP_HEADER_ENV];
      const req = request("http://example.test/api/auth/login", {
        "x-real-ip": "203.0.113.10",
        "cf-connecting-ip": "203.0.113.11",
        "x-forwarded-for": "203.0.113.12",
      });
      expect(getClientIp(req)).toBeNull();
    });

    it("extracts a single IP literal from the configured trusted header", () => {
      process.env[TRUSTED_PROXY_IP_HEADER_ENV] = "x-real-ip";
      expect(getClientIp(request("http://example.test/", { "x-real-ip": "203.0.113.10" }))).toBe(
        "203.0.113.10",
      );
      expect(getClientIp(request("http://example.test/", { "x-real-ip": " 203.0.113.10 " }))).toBe(
        "203.0.113.10",
      );
      expect(getClientIp(request("http://example.test/", { "x-real-ip": "2001:DB8::1" }))).toBe(
        "2001:db8::1",
      );
      expect(getClientIp(request("http://example.test/", { "x-real-ip": "[2001:db8::1]" }))).toBe(
        "2001:db8::1",
      );
    });

    it("rejects lists, ports, invalid values and oversized headers", () => {
      process.env[TRUSTED_PROXY_IP_HEADER_ENV] = "cf-connecting-ip";
      for (const raw of [
        "",
        "   ",
        "203.0.113.10, 198.51.100.1",
        "203.0.113.10:8080",
        "not-an-ip",
        "203.0.113.999",
        "1".repeat(65),
      ]) {
        expect(
          getClientIp(request("http://example.test/", { "cf-connecting-ip": raw })),
          `expected null for ${JSON.stringify(raw)}`,
        ).toBeNull();
      }
      // Only the configured header is read; other headers are ignored.
      expect(
        getClientIp(
          request("http://example.test/", {
            "cf-connecting-ip": "203.0.113.20",
            "x-real-ip": "203.0.113.21",
          }),
        ),
      ).toBe("203.0.113.20");
      expect(
        getClientIp(request("http://example.test/", { "x-real-ip": "203.0.113.21" })),
      ).toBeNull();
    });
  });

  describe("getUserAgent", () => {
    it("trims, bounds to 512 characters and returns null when absent", () => {
      expect(getUserAgent(request("http://example.test/"))).toBeNull();
      expect(getUserAgent(request("http://example.test/", { "user-agent": "  agent/1.0  " }))).toBe(
        "agent/1.0",
      );
      expect(
        getUserAgent(request("http://example.test/", { "user-agent": "u".repeat(700) })),
      ).toHaveLength(512);
      expect(getUserAgent(request("http://example.test/", { "user-agent": "   " }))).toBeNull();
    });
  });

  describe("cookie options", () => {
    it("builds secure-by-default HttpOnly session cookies and clears them on logout", () => {
      const expiresAt = new Date("2026-12-23T12:00:00Z");
      expect(sessionCookieOptions(expiresAt)).toEqual({
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
        expires: expiresAt,
      });
      expect(clearSessionCookieOptions()).toEqual({
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
        maxAge: 0,
        expires: new Date(0),
      });
    });
  });
});
