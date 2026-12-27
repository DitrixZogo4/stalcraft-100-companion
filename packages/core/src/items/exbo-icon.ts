import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";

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

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value >>> 1) ^ ((value & 1) !== 0 ? 0xedb88320 : 0);
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const PNG_CHANNELS_BY_COLOR_TYPE: Readonly<Record<number, number>> = {
  0: 1,
  2: 3,
  3: 1,
  4: 2,
  6: 4,
};

const ADAM7_PASSES = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

/** Validates the bounded zlib stream and PNG scanline layout without reconstructing pixels. */
function hasValidImageData(
  chunks: readonly Buffer[],
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlace: number,
): boolean {
  const channels = PNG_CHANNELS_BY_COLOR_TYPE[colorType];
  if (channels === undefined || chunks.length === 0) return false;

  const passes: readonly (readonly [number, number, number, number])[] =
    interlace === 1 ? ADAM7_PASSES : [[0, 0, 1, 1]];
  const rows: { readonly rowBytes: number; readonly height: number }[] = [];
  let expectedBytes = 0;
  for (const [startX, startY, stepX, stepY] of passes) {
    const passWidth = width > startX ? Math.ceil((width - startX) / stepX) : 0;
    const passHeight = height > startY ? Math.ceil((height - startY) / stepY) : 0;
    if (passWidth === 0 || passHeight === 0) continue;
    const rowBytes = Math.ceil((passWidth * channels * bitDepth) / 8);
    rows.push({ rowBytes, height: passHeight });
    expectedBytes += (rowBytes + 1) * passHeight;
  }
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1) return false;

  const compressed = Buffer.concat(chunks);
  let inflated: Uint8Array;
  let consumedBytes: number;
  try {
    const result = inflateSync(compressed, {
      info: true,
      maxOutputLength: expectedBytes + 1,
    }) as unknown as {
      readonly buffer: Uint8Array;
      readonly engine: { readonly bytesWritten: number };
    };
    inflated = result.buffer;
    consumedBytes = result.engine.bytesWritten;
  } catch {
    return false;
  }
  if (inflated.byteLength !== expectedBytes || consumedBytes !== compressed.byteLength) {
    return false;
  }

  let offset = 0;
  for (const row of rows) {
    for (let index = 0; index < row.height; index += 1) {
      const filter = inflated[offset];
      if (filter === undefined || filter > 4) return false;
      offset += row.rowBytes + 1;
    }
  }
  return offset === inflated.byteLength;
}
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ (PNG_CRC_TABLE[(crc ^ byte) & 0xff] ?? 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Validates canonical EXBO icon paths, chunk integrity and bounded PNG image data. */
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
  if (id.length === 0 || Buffer.byteLength(id, "utf8") > 128 || /[\u0000-\u001f\u007f]/.test(id)) {
    return fail("invalid_icon_path", "The icon path does not contain a valid opaque item ID.");
  }
  const categorySegments = segments.slice(2, -1);
  if (categorySegments.some((segment) => !/^[A-Za-z0-9_-]+$/.test(segment))) {
    return fail("invalid_icon_path", "The icon path contains an unsupported category segment.");
  }
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.byteLength < 57 ||
    bytes.byteLength > EXBO_ITEM_ICON_MAX_BYTES
  ) {
    return fail("invalid_icon", "The PNG icon is incomplete or exceeds the configured byte limit.");
  }
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return fail("invalid_png_signature", "The icon file does not have a PNG signature.");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let bitDepth = -1;
  let sawHeader = false;
  let sawPalette = false;
  let sawImageData = false;
  let imageDataEnded = false;
  let sawImageEnd = false;
  let interlace = -1;
  const imageDataChunks: Buffer[] = [];

  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) {
      return fail("invalid_png_chunk", "The PNG icon ends inside a chunk header.");
    }
    const chunkLength = bytes.readUInt32BE(offset);
    const chunkType = bytes.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const crcOffset = dataStart + chunkLength;
    const chunkEnd = crcOffset + 4;
    if (
      !/^[A-Za-z]{4}$/.test(chunkType) ||
      !Number.isSafeInteger(chunkEnd) ||
      chunkEnd > bytes.byteLength
    ) {
      return fail("invalid_png_chunk", "The PNG icon contains an invalid or truncated chunk.");
    }
    const actualCrc = crc32(bytes.subarray(offset + 4, crcOffset));
    if (actualCrc !== bytes.readUInt32BE(crcOffset)) {
      return fail("invalid_png_crc", "A PNG chunk failed its CRC integrity check.");
    }

    if (!sawHeader) {
      if (chunkType !== "IHDR" || chunkLength !== 13 || offset !== 8) {
        return fail("invalid_png_header", "The PNG icon does not start with one valid IHDR chunk.");
      }
      width = bytes.readUInt32BE(dataStart);
      height = bytes.readUInt32BE(dataStart + 4);
      bitDepth = bytes[dataStart + 8] ?? -1;
      colorType = bytes[dataStart + 9] ?? -1;
      interlace = bytes[dataStart + 12] ?? -1;
      const validDepths: Readonly<Record<number, readonly number[]>> = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      };
      if (
        width < 1 ||
        height < 1 ||
        width > EXBO_ITEM_ICON_MAX_DIMENSION ||
        height > EXBO_ITEM_ICON_MAX_DIMENSION ||
        !validDepths[colorType]?.includes(bitDepth) ||
        bytes[dataStart + 10] !== 0 ||
        bytes[dataStart + 11] !== 0 ||
        (bytes[dataStart + 12] !== 0 && bytes[dataStart + 12] !== 1)
      ) {
        return fail(
          "invalid_png_dimensions",
          "The PNG header contains unsupported dimensions or image parameters.",
        );
      }
      sawHeader = true;
    } else if (chunkType === "IHDR") {
      return fail("invalid_png_header", "The PNG icon contains more than one IHDR chunk.");
    }

    if (sawImageData && chunkType !== "IDAT" && chunkType !== "IEND") {
      imageDataEnded = true;
    }

    if (chunkType === "PLTE") {
      if (
        sawImageData ||
        sawPalette ||
        colorType === 0 ||
        colorType === 4 ||
        chunkLength < 3 ||
        chunkLength % 3 !== 0 ||
        chunkLength > 768 ||
        (colorType === 3 && chunkLength / 3 > 2 ** bitDepth)
      ) {
        return fail("invalid_png_palette", "The PNG icon contains an invalid color palette.");
      }
      sawPalette = true;
    } else if (chunkType === "IDAT") {
      if (imageDataEnded) {
        return fail("invalid_png_image_data", "PNG IDAT chunks must be consecutive.");
      }
      if (colorType === 3 && !sawPalette) {
        return fail(
          "invalid_png_palette",
          "An indexed PNG icon is missing its palette before image data.",
        );
      }
      imageDataChunks.push(bytes.subarray(dataStart, crcOffset));
      sawImageData = true;
    } else if (chunkType === "IEND") {
      if (chunkLength !== 0 || !sawImageData || chunkEnd !== bytes.byteLength) {
        return fail("invalid_png_end", "The PNG icon has an invalid IEND chunk or trailing bytes.");
      }
      sawImageEnd = true;
      offset = chunkEnd;
      break;
    } else if (
      chunkType !== "IHDR" &&
      chunkType !== "PLTE" &&
      chunkType !== "IDAT" &&
      /^[A-Z]/.test(chunkType)
    ) {
      return fail("unsupported_png_chunk", "The PNG icon contains an unsupported critical chunk.");
    }

    offset = chunkEnd;
  }

  if (!sawHeader || !sawImageData || !sawImageEnd) {
    return fail(
      "invalid_png_end",
      "The PNG icon is missing required image data or its final IEND chunk.",
    );
  }
  if (!hasValidImageData(imageDataChunks, width, height, bitDepth, colorType, interlace)) {
    return fail(
      "invalid_png_image_data",
      "The PNG image data is not a valid bounded zlib scanline stream.",
    );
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
