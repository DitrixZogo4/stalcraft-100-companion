import { describe, expect, it } from "vitest";
import { parseFetchConfig } from "../../src/config.ts";
import { SourceAdapterError } from "../../src/errors.ts";
import { createSourceAdapterRegistry, defaultSourceAdapterRegistry } from "../../src/registry.ts";
import type { AdapterId } from "../../src/types.ts";

describe("source adapter registry", () => {
  it("registers the built-in http and feed adapters", () => {
    expect(defaultSourceAdapterRegistry.list().map((adapter) => adapter.id)).toEqual([
      "http",
      "feed",
    ]);
    expect(defaultSourceAdapterRegistry.get("http")?.id).toBe("http");
    expect(defaultSourceAdapterRegistry.get("feed")?.id).toBe("feed");
  });

  it("resolves http by default and feed when configured", () => {
    expect(defaultSourceAdapterRegistry.resolve(parseFetchConfig({})).id).toBe("http");
    expect(defaultSourceAdapterRegistry.resolve(parseFetchConfig({ adapter: "http" })).id).toBe(
      "http",
    );
    expect(defaultSourceAdapterRegistry.resolve(parseFetchConfig({ adapter: "feed" })).id).toBe(
      "feed",
    );
  });

  it("never resolves an adapter for manual observation sources", () => {
    try {
      defaultSourceAdapterRegistry.resolve(parseFetchConfig({ manual: true }));
      throw new Error("expected manual source to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(SourceAdapterError);
      expect((error as SourceAdapterError).code).toBe("manual_source");
      expect((error as SourceAdapterError).transient).toBe(false);
    }
  });

  it("reports unsupported adapters instead of falling back to http", () => {
    const registry = createSourceAdapterRegistry([]);
    try {
      registry.resolve({ ...parseFetchConfig({}), adapter: "browser" as AdapterId });
      throw new Error("expected unsupported adapter to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(SourceAdapterError);
      expect((error as SourceAdapterError).code).toBe("unsupported_adapter");
      expect((error as SourceAdapterError).transient).toBe(false);
    }
  });
});
