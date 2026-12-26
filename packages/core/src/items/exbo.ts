/**
 * Validates individual JSON item records from EXBO's public STALZONE Items
 * Database. This stage is intentionally pure: it never performs HTTP,
 * persists data, promotes confidence, or creates claims.
 *
 * The upstream item ID is an opaque, case-sensitive string. Files under
 * _variants are presentation variants of a base item and are skipped rather
 * than imported as independent items.
 */

export const EXBO_ITEM_REALMS = ["global", "ru"] as const;
export type ExboItemRealm = (typeof EXBO_ITEM_REALMS)[number];

export const EXBO_ITEM_TYPES = [
  "weapon",
  "armor",
  "artifact",
  "consumable",
  "currency",
  "cosmetic",
  "collectible",
  "other",
] as const;
export type ExboItemType = (typeof EXBO_ITEM_TYPES)[number];

export const EXBO_ITEM_MAX_JSON_BYTES = 256 * 1024;

export interface ExboItemRecord {
  readonly realm: ExboItemRealm;
  /** Opaque, case-sensitive upstream item ID. */
  readonly id: string;
  /** Stable internal key; realm is part of the key because IDs are realm-scoped. */
  readonly slug: string;
  readonly category: string;
  readonly itemType: ExboItemType;
  readonly name: string;
  readonly names: Readonly<Record<string, string>>;
  readonly iconPathCandidate: string;
  readonly sourcePath: string;
  /** Original validated JSON object, preserved without rewriting unknown fields. */
  readonly rawPayload: Readonly<Record<string, unknown>>;
}

export type ExboItemParseErrorCode =
  | "invalid_path"
  | "unsupported_realm"
  | "unsupported_file"
  | "file_too_large"
  | "invalid_json"
  | "invalid_item"
  | "item_id_mismatch"
  | "category_mismatch"
  | "missing_name";

export type ExboItemParseResult =
  | { readonly kind: "item"; readonly item: ExboItemRecord }
  | { readonly kind: "skip"; readonly reason: "variant_file" }
  | {
      readonly kind: "error";
      readonly code: ExboItemParseErrorCode;
      readonly message: string;
    };

const ITEM_TYPE_BY_ROOT_CATEGORY: Readonly<Record<string, ExboItemType>> = {
  weapon: "weapon",
  armor: "armor",
  artefact: "artifact",
  cosmetics: "cosmetic",
  supply: "consumable",
  medicine: "consumable",
  grenade: "consumable",
  currency: "currency",
  collectible: "collectible",
};

function fail(code: ExboItemParseErrorCode, message: string): ExboItemParseResult {
  return { kind: "error", code, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function resolveItemType(category: string): ExboItemType {
  const rootCategory = category.split("/")[0] ?? "";
  return Object.hasOwn(ITEM_TYPE_BY_ROOT_CATEGORY, rootCategory)
    ? ITEM_TYPE_BY_ROOT_CATEGORY[rootCategory]!
    : "other";
}

function parseSourcePath(
  sourcePath: string,
):
  | {
      readonly kind: "valid";
      readonly realm: ExboItemRealm;
      readonly id: string;
      readonly category: string;
    }
  | { readonly kind: "variant" }
  | { readonly kind: "error"; readonly result: ExboItemParseResult } {
  if (
    typeof sourcePath !== "string" ||
    sourcePath.length === 0 ||
    sourcePath.length > 512 ||
    sourcePath.startsWith("/") ||
    sourcePath.includes("\\") ||
    sourcePath.includes("?") ||
    sourcePath.includes("#")
  ) {
    return {
      kind: "error",
      result: fail("invalid_path", "The source path is not a safe relative GitHub path."),
    };
  }

  const segments = sourcePath.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return {
      kind: "error",
      result: fail("invalid_path", "The source path contains an invalid path segment."),
    };
  }
  const realm = segments[0];
  if (realm !== "global" && realm !== "ru") {
    return {
      kind: "error",
      result: fail("unsupported_realm", "Only the global and ru realms are supported."),
    };
  }
  if (segments[1] !== "items" || !sourcePath.endsWith(".json") || segments.length < 4) {
    return {
      kind: "error",
      result: fail("unsupported_file", "The source path must point to a JSON item file."),
    };
  }
  if (segments.includes("_variants")) {
    return { kind: "variant" };
  }

  const fileName = segments.at(-1) ?? "";
  const id = fileName.slice(0, -".json".length);
  if (
    id.length === 0 ||
    Buffer.byteLength(id, "utf8") > 128 ||
    /[\u0000-\u001f\u007f]/.test(id)
  ) {
    return {
      kind: "error",
      result: fail("invalid_path", "The source path does not contain a valid opaque item ID."),
    };
  }
  const categorySegments = segments.slice(2, -1);
  if (categorySegments.some((segment) => !/^[A-Za-z0-9_-]+$/.test(segment))) {
    return {
      kind: "error",
      result: fail("invalid_path", "The source path contains an unsupported category segment."),
    };
  }
  const category = categorySegments.join("/");
  return { kind: "valid", realm, id, category };
}

/**
 * Parse one EXBO item JSON file using its repository-relative path as part of
 * the validation contract. Returns skip for variant files and stable,
 * non-sensitive errors for malformed or mismatched files.
 */
export function parseExboItemFile(sourcePath: string, content: string): ExboItemParseResult {
  const path = parseSourcePath(sourcePath);
  if (path.kind === "error") {
    return path.result;
  }
  if (path.kind === "variant") {
    return { kind: "skip", reason: "variant_file" };
  }
  if (typeof content !== "string") {
    return fail("invalid_json", "The item file must be UTF-8 JSON text.");
  }
  if (Buffer.byteLength(content, "utf8") > EXBO_ITEM_MAX_JSON_BYTES) {
    return fail("file_too_large", "The item JSON file exceeds the configured size limit.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    return fail("invalid_json", "The source file is not valid JSON.");
  }
  if (!isRecord(parsed)) {
    return fail("invalid_item", "The source JSON root must be an object.");
  }

  if (parsed.id !== path.id) {
    return fail("item_id_mismatch", "The JSON item ID does not match the repository filename.");
  }
  if (parsed.category !== path.category) {
    return fail(
      "category_mismatch",
      "The JSON item category does not match its repository directory.",
    );
  }

  if (!isRecord(parsed.name)) {
    return fail("missing_name", "The item name must be a supported text or translation object.");
  }

  const names = Object.create(null) as Record<string, string>;
  let name: string | null = null;
  if (parsed.name.type === "translation" && isRecord(parsed.name.lines)) {
    for (const [locale, rawName] of Object.entries(parsed.name.lines)) {
      const localizedName = nonEmptyString(rawName);
      if (localizedName) {
        names[locale] = localizedName.replace(/@/g, "\n");
      }
    }
    name = names.ru ?? names.en ?? null;
  } else if (parsed.name.type === "text") {
    const plainText = nonEmptyString(parsed.name.text);
    if (plainText) {
      names.default = plainText.replace(/@/g, "\n");
      name = names.default;
    }
  }
  if (!name) {
    return fail(
      "missing_name",
      "The item name must contain a non-empty text value or ru/en translation.",
    );
  }
  if (parsed.infoBlocks !== undefined && !Array.isArray(parsed.infoBlocks)) {
    return fail("invalid_item", "The item infoBlocks field must be an array when present.");
  }

  const category = path.category;
  const item: ExboItemRecord = {
    realm: path.realm,
    id: path.id,
    slug: `stalzone:${path.realm}:${encodeURIComponent(path.id)}`,
    category,
    itemType: resolveItemType(category),
    name,
    names,
    iconPathCandidate: `${path.realm}/icons/${category}/${path.id}.png`,
    sourcePath,
    rawPayload: parsed,
  };
  return { kind: "item", item };
}
