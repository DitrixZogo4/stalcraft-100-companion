import { createHash } from "node:crypto";

export const EXBO_ITEM_ICON_MAX_BYTES = 2 * 1024 * 1024;
export const EXBO_ITEM_ICON_MAX_DIMENSION = 2_048;

export interface ExboItemIconRecord {
  readonly realm: "global" | "ru";
  readonly id: string;
  readonly category: string;
  readonly sourcePath: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
}

export type ExboItemIconParseResult =
  | { readonly kind: "icon"; readonly icon: ExboItemIconRecord }
  | { readonly kind: "skip"; readonly reason: "variant_file" }
  | { readonly kind: "error"; readonly code: string; readonly message: string };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function fail(code: string, message: string): ExboItemIconParseResult {
  return { kind: "error", code, message };
}

/** Validates the canonical EXBO icon path and PNG header without decoding pixels. */
export function parseExboItemIcon(sourcePath: string, bytes: Buffer): ExboItemIconParseResult {
  if (
    typeof sourcePath !== "string" ||
    sourcePath.length === 0 ||
    sourcePath.length > 512 ||
    sourcePath.startsWith("/") ||
    sourcePath.includes("\\") ||
    sourcePath.includes("?") ||
    sourcePath.includes("#")
  ) {
    return fail("invalid_icon_path", "The icon path is not a safe relative GitHub path.");
  }

  const segments = sourcePath.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return fail("invalid_icon_path", "The icon path contains an invalid path segment.");
  }
  const realm = segments[0];
  if (realm !== "global" && realm !== "ru") {
    return fail("unsupported_icon_realm", "Only the global and ru realms are supported.");
  }
  if (segments[1] !== "icons" || !sourcePath.endsWith(".png") || segments.length < 4) {
    return fail("unsupported_icon_file", "The source path must point to a realm PNG icon.");
  }
  if (segments.includes("_variants")) {
    return { kind: "skip", reason: "variant_file" };
  }

  const fileName = segments.at(-1) ?? "";
  const id = fileName.slice(0, -".png".length);
  if (
    id.length === 0 ||
    Buffer.byteLength(id, "utf8") > 128 ||
    /[\u0000-\u001f\u007f]/.test(id)
  ) {
    return fail("invalid_icon_path", "The icon path does not contain a valid opaque item ID.");
  }
  const categorySegments = segments.slice(2, -1);
  if (categorySegments.some((segment) => !/^[A-Za-z0-9_-]+$/.test(segment))) {
    return fail("invalid_icon_path", "The icon path contains an unsupported category segment.");
  }
  if (!Buffer.isBuffer(bytes) || bytes.byteLength < 33 || bytes.byteLength > EXBO_ITEM_ICON_MAX_BYTES) {
    return fail("invalid_icon", "The PNG icon is empty or exceeds the configured byte limit.");
  }
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return fail("invalid_png_signature", "The icon file does not have a PNG signature.");
  }
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") {
    return fail("invalid_png_header", "The PNG icon does not start with a valid IHDR chunk.");
  }

  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (
    width < 1 ||
    height < 1 ||
    width > EXBO_ITEM_ICON_MAX_DIMENSION ||
    height > EXBO_ITEM_ICON_MAX_DIMENSION
  ) {
    return fail("invalid_png_dimensions", "The PNG icon dimensions are outside the allowed range.");
  }

  return {
    kind: "icon",
    icon: {
      realm,
      id,
      category: categorySegments.join("/"),
      sourcePath,
      bytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      width,
      height,
    },
  };
}
