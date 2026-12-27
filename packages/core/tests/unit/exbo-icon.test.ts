import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseExboItemIcon } from "../../src/items/exbo-icon.ts";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) !== 0 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const result = Buffer.alloc(data.byteLength + 12);
  result.writeUInt32BE(data.byteLength, 0);
  result.write(type, 4, 4, "ascii");
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, 8 + data.byteLength)), 8 + data.byteLength);
  return result;
}

function png(width = 1, height = 1, imageData?: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const pixels = Buffer.alloc((width * 4 + 1) * height);
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", ihdr),
    chunk("IDAT", imageData ?? deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("EXBO item icon validation (T-206)", () => {
  it("accepts a structurally valid PNG under a canonical realm/category/ID path", () => {
    const bytes = png();
    const result = parseExboItemIcon("global/icons/weapon/assault_rifle/AbC90.png", bytes);
    expect(result.kind).toBe("icon");
    if (result.kind !== "icon") return;
    expect(result.icon).toMatchObject({
      realm: "global",
      id: "AbC90",
      category: "weapon/assault_rifle",
      width: 1,
      height: 1,
    });
    expect(result.icon.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.icon.bytes).toBe(bytes);
  });

  it("rejects invalid PNG image data with otherwise valid chunk CRCs", () => {
    const path = "global/icons/weapon/AbC90.png";

    expect(parseExboItemIcon(path, png(1, 1, Buffer.from("not a zlib stream")))).toMatchObject({
      kind: "error",
      code: "invalid_png_image_data",
    });
    expect(parseExboItemIcon(path, png(1, 1, deflateSync(Buffer.alloc(4))))).toMatchObject({
      kind: "error",
      code: "invalid_png_image_data",
    });
    expect(
      parseExboItemIcon(path, png(1, 1, deflateSync(Buffer.from([5, 0, 0, 0, 0])))),
    ).toMatchObject({ kind: "error", code: "invalid_png_image_data" });
    expect(
      parseExboItemIcon(
        path,
        png(1, 1, Buffer.concat([deflateSync(Buffer.alloc(5)), Buffer.from([0])])),
      ),
    ).toMatchObject({ kind: "error", code: "invalid_png_image_data" });
  });

  it("skips _variants paths and rejects traversal or unsupported paths", () => {
    expect(parseExboItemIcon("global/icons/weapon/_variants/AbC90.png", png())).toMatchObject({
      kind: "skip",
      reason: "variant_file",
    });
    expect(parseExboItemIcon("../global/icons/weapon/AbC90.png", png())).toMatchObject({
      kind: "error",
      code: "invalid_icon_path",
    });
    expect(parseExboItemIcon("global/items/weapon/AbC90.png", png())).toMatchObject({
      kind: "error",
      code: "unsupported_icon_file",
    });
  });

  it("rejects fake PNG headers, invalid chunk CRCs and oversized dimensions", () => {
    expect(parseExboItemIcon("global/icons/weapon/AbC90.png", Buffer.alloc(64))).toMatchObject({
      kind: "error",
      code: "invalid_png_signature",
    });

    const corrupt = png();
    corrupt[corrupt.length - 1] = (corrupt[corrupt.length - 1] ?? 0) ^ 1;
    expect(parseExboItemIcon("global/icons/weapon/AbC90.png", corrupt)).toMatchObject({
      kind: "error",
      code: "invalid_png_crc",
    });

    expect(parseExboItemIcon("global/icons/weapon/AbC90.png", png(2_049, 1))).toMatchObject({
      kind: "error",
      code: "invalid_png_dimensions",
    });
  });
});
