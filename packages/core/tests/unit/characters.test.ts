import { describe, expect, it } from "vitest";
import {
  isCharacterUuid,
  parseCharacterCreateInput,
  parseCharacterFactionInput,
  parseCharacterUpdateInput,
  parsePlaythroughCreateInput,
} from "../../src/characters/validation.ts";

const UUID = "00000000-0000-7000-8000-000000000001";

describe("T-401 character input validation", () => {
  it("accepts only the two playable character sides", () => {
    expect(
      parseCharacterCreateInput({ name: "Север", side: "stalker", notes: null }).success,
    ).toBe(true);
    expect(
      parseCharacterCreateInput({ name: "Шрам", side: "bandit", notes: "test" }).success,
    ).toBe(true);
    expect(parseCharacterCreateInput({ name: "NPC", side: "neutral" }).success).toBe(false);
  });

  it("trims and bounds profile names and notes", () => {
    expect(
      parseCharacterCreateInput({ name: "  Север  ", side: "stalker" }),
    ).toMatchObject({ success: true, data: { name: "Север", notes: null } });
    expect(parseCharacterCreateInput({ name: " ", side: "stalker" }).success).toBe(false);
    expect(parseCharacterCreateInput({ name: "x".repeat(41), side: "stalker" }).success).toBe(
      false,
    );
    expect(
      parseCharacterCreateInput({ name: "Север", side: "stalker", notes: "x".repeat(2001) })
        .success,
    ).toBe(false);
  });

  it("requires at least one field when updating and rejects unknown fields", () => {
    expect(parseCharacterUpdateInput({}).success).toBe(false);
    expect(parseCharacterUpdateInput({ name: "  Новый позывной " })).toMatchObject({
      success: true,
      data: { name: "Новый позывной" },
    });
    expect(parseCharacterUpdateInput({ notes: null })).toMatchObject({ success: true });
    expect(parseCharacterUpdateInput({ side: "bandit" }).success).toBe(false);
  });

  it("validates faction and playthrough references and bounded text", () => {
    expect(parseCharacterFactionInput({ factionId: UUID }).success).toBe(true);
    expect(parseCharacterFactionInput({ factionId: "not-a-uuid" }).success).toBe(false);
    expect(
      parseCharacterFactionInput({ factionId: UUID, note: "x".repeat(2001) }).success,
    ).toBe(false);
    expect(parsePlaythroughCreateInput({ title: " Основной путь " })).toMatchObject({
      success: true,
      data: { title: "Основной путь", guideVersionId: null },
    });
    expect(parsePlaythroughCreateInput({ title: "" }).success).toBe(false);
    expect(
      parsePlaythroughCreateInput({ title: "Основной путь", guideVersionId: "bad" }).success,
    ).toBe(false);
  });

  it("recognizes UUID route parameters", () => {
    expect(isCharacterUuid(UUID)).toBe(true);
    expect(isCharacterUuid("invalid")).toBe(false);
  });
});
