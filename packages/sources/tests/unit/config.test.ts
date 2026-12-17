import { describe, expect, it } from "vitest";
import { FETCH_CONFIG_LIMITS, parseFetchConfig } from "../../src/config.ts";
import { SourceAdapterError } from "../../src/errors.ts";

function expectConfigError(fn: () => unknown, pattern: RegExp): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SourceAdapterError);
    const adapterError = error as SourceAdapterError;
    expect(adapterError.code).toBe("invalid_config");
    expect(adapterError.transient).toBe(false);
    expect(adapterError.message).toMatch(pattern);
    return;
  }
  throw new Error("Expected parseFetchConfig to throw");
}

describe("parseFetchConfig", () => {
  it("returns defaults for missing or null config", () => {
    for (const raw of [undefined, null]) {
      const parsed = parseFetchConfig(raw);
      expect(parsed).toEqual({
        adapter: undefined,
        manual: false,
        headers: {},
        timeoutMs: undefined,
        maxResponseBytes: undefined,
        maxRedirects: undefined,
        rateLimitPerMinute: undefined,
      });
    }
  });

  it("parses a full valid config, normalizes headers and maps rss/atom to the feed adapter", () => {
    const parsed = parseFetchConfig({
      adapter: "RSS",
      manual: false,
      headers: { "X-Fixture": "ok", Accept: "application/rss+xml" },
      timeoutMs: 5_000,
      maxResponseBytes: 2_048,
      maxRedirects: 0,
      rateLimitPerMinute: 12,
    });
    expect(parsed.adapter).toBe("feed");
    expect(parsed.headers).toEqual({ "x-fixture": "ok", accept: "application/rss+xml" });
    expect(parsed.timeoutMs).toBe(5_000);
    expect(parsed.maxResponseBytes).toBe(2_048);
    expect(parsed.maxRedirects).toBe(0);
    expect(parsed.rateLimitPerMinute).toBe(12);
    expect(parseFetchConfig({ adapter: "atom" }).adapter).toBe("feed");
    expect(parseFetchConfig({ adapter: "HTTP" }).adapter).toBe("http");
  });

  it("marks manual sources from fetch_config.manual", () => {
    expect(parseFetchConfig({ manual: true }).manual).toBe(true);
  });

  it("rejects non-object configs and unknown keys", () => {
    expectConfigError(() => parseFetchConfig([]), /JSON object/);
    expectConfigError(() => parseFetchConfig("x"), /JSON object/);
    expectConfigError(
      () => parseFetchConfig({ url: "https://example.test" }),
      /Unknown fetch_config key/,
    );
  });

  it("rejects invalid manual flag and adapter values", () => {
    expectConfigError(() => parseFetchConfig({ manual: "yes" }), /manual must be a boolean/);
    expectConfigError(() => parseFetchConfig({ adapter: 42 }), /adapter must be a string/);
    expectConfigError(() => parseFetchConfig({ adapter: "selenium" }), /Unknown source adapter/);
  });

  it("enforces numeric bounds", () => {
    expectConfigError(
      () => parseFetchConfig({ timeoutMs: FETCH_CONFIG_LIMITS.minTimeoutMs - 1 }),
      /timeoutMs must be an integer/,
    );
    expectConfigError(() => parseFetchConfig({ timeoutMs: 1.5 }), /timeoutMs must be an integer/);
    expectConfigError(
      () => parseFetchConfig({ maxResponseBytes: FETCH_CONFIG_LIMITS.maxMaxResponseBytes + 1 }),
      /maxResponseBytes must be an integer/,
    );
    expectConfigError(
      () => parseFetchConfig({ maxRedirects: 11 }),
      /maxRedirects must be an integer/,
    );
    expectConfigError(
      () => parseFetchConfig({ rateLimitPerMinute: 0 }),
      /rateLimitPerMinute must be an integer/,
    );
  });

  it("rejects forbidden, malformed and duplicate headers", () => {
    expectConfigError(
      () => parseFetchConfig({ headers: { Host: "evil.test" } }),
      /cannot be overridden/,
    );
    expectConfigError(
      () => parseFetchConfig({ headers: { "Accept-Encoding": "identity" } }),
      /cannot be overridden/,
    );
    expectConfigError(() => parseFetchConfig({ headers: { "X-Test": "a\r\nb" } }), /invalid value/);
    expectConfigError(
      () => parseFetchConfig({ headers: { "Bad Name": "x" } }),
      /invalid characters/,
    );
    expectConfigError(() => parseFetchConfig({ headers: { "X-Test": 5 } }), /string value/);
    expectConfigError(
      () => parseFetchConfig({ headers: { "X-A": "1", "x-a": "2" } }),
      /defined more than once/,
    );
  });
});
