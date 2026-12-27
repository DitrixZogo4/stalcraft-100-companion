import { describe, expect, it } from "vitest";
import {
  EXBO_ITEM_MAX_JSON_BYTES,
  parseExboItemFile,
  type ExboItemParseResult,
} from "../../src/index.ts";

function itemPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "AbC90",
    category: "weapon/assault_rifle",
    name: {
      type: "translation",
      key: "item.example.name",
      args: {},
      lines: { ru: "Тестовое оружие", en: "Test weapon", fr: "Arme de test" },
    },
    color: "RANK_VETERAN",
    status: { state: "PERSONAL_ON_USE" },
    infoBlocks: [],
    ...overrides,
  };
}

function parse(path: string, payload: unknown): ExboItemParseResult {
  const serialized = JSON.stringify(payload);
  if (serialized === undefined) {
    throw new Error("The test payload must be JSON serializable.");
  }
  return parseExboItemFile(path, serialized);
}

describe("EXBO item file parser (T-206)", () => {
  it("parses a global item and preserves its opaque case-sensitive ID and raw payload", () => {
    const payload = itemPayload();
    const result = parse("global/items/weapon/assault_rifle/AbC90.json", payload);

    expect(result.kind).toBe("item");
    if (result.kind !== "item") {
      return;
    }
    expect(result.item).toMatchObject({
      realm: "global",
      id: "AbC90",
      slug: "stalzone:global:AbC90",
      category: "weapon/assault_rifle",
      itemType: "weapon",
      name: "Тестовое оружие",
      names: { ru: "Тестовое оружие", en: "Test weapon", fr: "Arme de test" },
      iconPathCandidate: "global/icons/weapon/assault_rifle/AbC90.png",
      sourcePath: "global/items/weapon/assault_rifle/AbC90.json",
      rawPayload: payload,
    });
  });

  it("preserves opaque ID characters and case without numeric normalization", () => {
    const payload = itemPayload({ id: "Item ID-X" });
    const result = parse("global/items/weapon/assault_rifle/Item ID-X.json", payload);

    expect(result.kind).toBe("item");
    if (result.kind === "item") {
      expect(result.item.id).toBe("Item ID-X");
      expect(result.item.slug).toBe("stalzone:global:Item%20ID-X");
    }
  });

  it("keeps untrusted translation keys out of the object prototype", () => {
    const lines = JSON.parse(
      '{"__proto__":"not a prototype","constructor":"not a constructor","ru":"Безопасное имя"}',
    ) as Record<string, unknown>;
    const payload = itemPayload({
      name: { type: "translation", key: "item.example.name", args: {}, lines },
    });
    const result = parse("global/items/weapon/assault_rifle/AbC90.json", payload);
    expect(result.kind).toBe("item");
    if (result.kind === "item") {
      expect(result.item.names.ru).toBe("Безопасное имя");
      expect(Object.getPrototypeOf(result.item.names)).toBeNull();
      expect(Object.hasOwn(result.item.names, "__proto__")).toBe(true);
    }
  });

  it("accepts the official single-segment backpacks category and matching icon path", () => {
    const payload = itemPayload({
      id: "0ndk",
      category: "backpacks",
      name: {
        type: "translation",
        key: "item.bag.tasche.name",
        args: {},
        lines: { ru: "Ягдташ", en: "Jagdtasche" },
      },
    });
    const result = parse("global/items/backpacks/0ndk.json", payload);

    expect(result.kind).toBe("item");
    if (result.kind === "item") {
      expect(result.item).toMatchObject({
        realm: "global",
        id: "0ndk",
        slug: "stalzone:global:0ndk",
        category: "backpacks",
        itemType: "other",
        name: "Ягдташ",
        iconPathCandidate: "global/icons/backpacks/0ndk.png",
        sourcePath: "global/items/backpacks/0ndk.json",
      });
    }
  });

  it("supports plain text item names for non-localized values", () => {
    const payload = itemPayload({
      category: "currency/token",
      name: { type: "text", text: "$5" },
    });
    const result = parse("global/items/currency/token/AbC90.json", payload);

    expect(result.kind).toBe("item");
    if (result.kind === "item") {
      expect(result.item.name).toBe("$5");
      expect(result.item.names).toEqual({ default: "$5" });
      expect(result.item.itemType).toBe("currency");
    }
  });

  it("converts EXBO at-sign markers to display line breaks without changing raw JSON", () => {
    const payload = itemPayload({
      name: { type: "text", text: "First line@Second line" },
    });
    const result = parse("global/items/weapon/assault_rifle/AbC90.json", payload);
    expect(result.kind).toBe("item");
    if (result.kind === "item") {
      expect(result.item.name).toBe("First line\nSecond line");
      expect(result.item.names.default).toBe("First line\nSecond line");
      expect(result.item.rawPayload).toEqual(payload);
      expect((result.item.rawPayload.name as { text: string }).text).toBe("First line@Second line");
    }
  });

  it("uses the English translation when a Russian line is absent", () => {
    const payload = itemPayload({
      category: "weapon/pistol",
      name: {
        type: "translation",
        key: "item.example.name",
        args: {},
        lines: { en: "English only" },
      },
    });
    const result = parse("ru/items/weapon/pistol/AbC90.json", payload);

    expect(result.kind).toBe("item");
    if (result.kind === "item") {
      expect(result.item.realm).toBe("ru");
      expect(result.item.name).toBe("English only");
    }
  });

  it.each([
    ["armor/clothes", "armor"],
    ["artefact/gravity", "artifact"],
    ["cosmetics/armor_style", "cosmetic"],
    ["supply/drink", "consumable"],
    ["medicine", "consumable"],
    ["grenade", "consumable"],
    ["attachment/barrel", "other"],
  ])("maps category %s to the internal item type %s", (category, expectedType) => {
    const payload = itemPayload({ category });
    const result = parse(`global/items/${category}/AbC90.json`, payload);

    expect(result.kind).toBe("item");
    if (result.kind === "item") {
      expect(result.item.itemType).toBe(expectedType);
    }
  });

  it("treats unknown upstream categories as other instead of guessing", () => {
    const payload = itemPayload({ category: "future_category/subtype" });
    const result = parse("global/items/future_category/subtype/AbC90.json", payload);

    expect(result.kind).toBe("item");
    if (result.kind === "item") {
      expect(result.item.itemType).toBe("other");
    }
  });

  it.each(["__proto__", "constructor", "toString"])(
    "treats prototype property category root %s as an unmapped type",
    (rootCategory) => {
      const category = `${rootCategory}/example`;
      const result = parse(`global/items/${category}/AbC90.json`, itemPayload({ category }));

      expect(result.kind).toBe("item");
      if (result.kind === "item") {
        expect(result.item.itemType).toBe("other");
      }
    },
  );

  it("skips _variants paths and does not create independent item records", () => {
    const result = parseExboItemFile("global/items/armor/clothes/_variants/AbC90/1.json", "{}");
    expect(result).toEqual({ kind: "skip", reason: "variant_file" });
  });

  it.each([
    ["../global/items/weapon/AbC90.json", "invalid_path"],
    ["/global/items/weapon/AbC90.json", "invalid_path"],
    ["global/items/weapon/../AbC90.json", "invalid_path"],
    ["unknown/items/weapon/AbC90.json", "unsupported_realm"],
    ["global/achievements.json", "unsupported_file"],
    ["global/items/weapon/AbC90.txt", "unsupported_file"],
  ])("rejects unsafe or unsupported repository path %s", (path, code) => {
    const result = parseExboItemFile(path, JSON.stringify(itemPayload()));
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.code).toBe(code);
    }
  });

  it("rejects JSON IDs that do not exactly match the filename", () => {
    const result = parse("global/items/weapon/assault_rifle/ABC90.json", itemPayload());
    expect(result).toMatchObject({ kind: "error", code: "item_id_mismatch" });
  });

  it("rejects a JSON category that does not match its directory", () => {
    const result = parse("global/items/weapon/pistol/AbC90.json", itemPayload());
    expect(result).toMatchObject({ kind: "error", code: "category_mismatch" });
  });

  it("rejects invalid JSON and oversized files without echoing file content", () => {
    expect(
      parseExboItemFile("global/items/weapon/assault_rifle/AbC90.json", "{secret").kind,
    ).toBe("error");
    const oversized = " ".repeat(EXBO_ITEM_MAX_JSON_BYTES + 1);
    expect(
      parseExboItemFile("global/items/weapon/assault_rifle/AbC90.json", oversized),
    ).toMatchObject({
      kind: "error",
      code: "file_too_large",
    });
  });

  it("rejects items without a usable Russian or English translation", () => {
    const payload = itemPayload({
      name: {
        type: "translation",
        key: "item.example.name",
        args: {},
        lines: { fr: "Nom français" },
      },
    });
    const result = parse("global/items/weapon/assault_rifle/AbC90.json", payload);
    expect(result).toMatchObject({ kind: "error", code: "missing_name" });
  });

  it("rejects malformed infoBlocks and allows the field to be absent", () => {
    const malformed = parse(
      "global/items/weapon/assault_rifle/AbC90.json",
      itemPayload({ infoBlocks: {} }),
    );
    expect(malformed).toMatchObject({ kind: "error", code: "invalid_item" });

    const withoutInfo = parse(
      "global/items/weapon/assault_rifle/AbC90.json",
      itemPayload({ infoBlocks: undefined }),
    );
    expect(withoutInfo.kind).toBe("item");
  });
});
