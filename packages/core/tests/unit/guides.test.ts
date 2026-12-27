import { describe, expect, it } from "vitest";
import {
  canonicalizeGuideSnapshot,
  hashGuideContentSnapshot,
  serializeGuideSnapshot,
} from "../../src/guides/snapshot.ts";
import { parseGuideDraftVersionInput } from "../../src/guides/validation.ts";

describe("T-304 canonical guide snapshots", () => {
  it("uses deterministic alphabetical object keys while preserving array order", () => {
    const first = { z: 1, items: [{ b: true, a: "text" }], a: { y: 2, x: 1 } };
    const second = { a: { x: 1, y: 2 }, items: [{ a: "text", b: true }], z: 1 };
    expect(serializeGuideSnapshot(first)).toBe(serializeGuideSnapshot(second));
    expect(hashGuideContentSnapshot(first)).toBe(hashGuideContentSnapshot(second));
    expect(serializeGuideSnapshot(first)).toBe(
      '{"a":{"x":1,"y":2},"items":[{"a":"text","b":true}],"z":1}',
    );
  });

  it("keeps array order significant for guide content", () => {
    const first = { items: [{ position: 0 }, { position: 1 }] };
    const second = { items: [{ position: 1 }, { position: 0 }] };
    expect(hashGuideContentSnapshot(first)).not.toBe(hashGuideContentSnapshot(second));
  });

  it("rejects sparse arrays and object values with symbol keys", () => {
    const sparse: unknown[] = [];
    sparse.length = 1;
    expect(() => canonicalizeGuideSnapshot({ items: sparse })).toThrow();
    expect(() =>
      canonicalizeGuideSnapshot({ value: Object.assign({}, { [Symbol("secret")]: true }) }),
    ).toThrow();
  });

  it("rejects values that are not safely representable as JSON", () => {
    expect(() => canonicalizeGuideSnapshot([])).toThrow();
    expect(() => canonicalizeGuideSnapshot({ date: new Date() })).toThrow();
    expect(() => canonicalizeGuideSnapshot({ value: Number.NaN })).toThrow();
    expect(() => canonicalizeGuideSnapshot({ value: undefined })).toThrow();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalizeGuideSnapshot(cyclic)).toThrow();
  });

  it("rejects snapshots larger than 2 MiB", () => {
    expect(() => serializeGuideSnapshot({ text: "x".repeat(2 * 1024 * 1024) })).toThrow(/2 MiB/);
  });
});

describe("T-304 guide item validation", () => {
  const validBase = {
    sourceId: "0199f0a0-0000-7000-8000-000000000001",
    contentSnapshot: { schemaVersion: 1, items: [] },
  };

  it("accepts a pinned quest revision and a text-only note", () => {
    const result = parseGuideDraftVersionInput({
      ...validBase,
      items: [
        {
          itemType: "quest",
          questRevisionId: "0199f0a0-0000-7000-8000-000000000002",
        },
        { itemType: "note", note: "Не забудь проверить тайник." },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.items[0]?.questRevisionId).toBe("0199f0a0-0000-7000-8000-000000000002");
      expect(result.data.items[1]?.note).toBe("Не забудь проверить тайник.");
    }
  });

  it("rejects mismatched item types, multiple references and empty notes", () => {
    for (const item of [
      {
        itemType: "quest",
        questStepRevisionId: "0199f0a0-0000-7000-8000-000000000002",
      },
      {
        itemType: "quest",
        questRevisionId: "0199f0a0-0000-7000-8000-000000000002",
        mapMarkerRevisionId: "0199f0a0-0000-7000-8000-000000000003",
      },
      { itemType: "note", note: "   " },
    ]) {
      const result = parseGuideDraftVersionInput({ ...validBase, items: [item] });
      expect(result.success).toBe(false);
    }
  });
});
