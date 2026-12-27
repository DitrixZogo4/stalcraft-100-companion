import { deflateSync, gzipSync } from "node:zlib";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  EXBO_ARCHIVE_MAX_EXPANDED_BYTES,
  scanExboItemTarGz,
} from "../../src/items/exbo-archive.ts";

function octal(value: number, width: number): Buffer {
  return Buffer.from(value.toString(8).padStart(width - 1, "0") + "\0", "ascii");
}

function tarHeader(path: string, size: number, type = "0"): Buffer {
  const header = Buffer.alloc(512);
  header.write(path, 0, 100, "utf8");
  octal(0o644, 8).copy(header, 100);
  octal(0, 8).copy(header, 108);
  octal(0, 8).copy(header, 116);
  octal(size, 12).copy(header, 124);
  octal(1_700_000_000, 12).copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) {
    checksum += byte;
  }
  Buffer.from(checksum.toString(8).padStart(6, "0") + "\0 ", "ascii").copy(header, 148);
  return header;
}

function tarEntry(path: string, content: Buffer | string, type = "0"): Buffer {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const padding = Buffer.alloc((512 - (body.byteLength % 512)) % 512);
  return Buffer.concat([tarHeader(path, body.byteLength, type), body, padding]);
}

function paxRecord(key: string, value: string): Buffer {
  const record = `${key}=${value}\n`;
  let length = Buffer.byteLength(record, "utf8") + 2;
  for (;;) {
    const next = Buffer.byteLength(String(length), "ascii") + 1 + Buffer.byteLength(record, "utf8");
    if (next === length) {
      break;
    }
    length = next;
  }
  return Buffer.from(`${length} ${record}`, "utf8");
}

function makeTarGz(entries: readonly Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

function pngCrc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) !== 0 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const result = Buffer.alloc(data.byteLength + 12);
  result.writeUInt32BE(data.byteLength, 0);
  result.write(type, 4, 4, "ascii");
  data.copy(result, 8);
  result.writeUInt32BE(pngCrc32(result.subarray(4, 8 + data.byteLength)), 8 + data.byteLength);
  return result;
}

function validPng(): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(Buffer.from([0, 0, 0, 0, 0]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function validItem(id = "AbC90"): Record<string, unknown> {
  return {
    id,
    category: "weapon/assault_rifle",
    name: {
      type: "translation",
      key: "item.example.name",
      args: {},
      lines: { ru: "Тестовое оружие", en: "Test weapon" },
    },
    color: "RANK_VETERAN",
    infoBlocks: [],
  };
}

async function scan2(
  entries: readonly Buffer[],
  options: Parameters<typeof scanExboItemTarGz>[1] = {},
) {
  const archive = makeTarGz(entries);
  return scanExboItemTarGz(Readable.from([archive]), options);
}

describe("EXBO item TAR.GZ archive scanner (T-206)", () => {
  it("streams selected global and ru JSON entries and ignores unrelated files", async () => {
    const collected: string[] = [];
    const result = await scan2(
      [
        tarEntry(
          "stalzone-database/global/items/weapon/assault_rifle/AbC90.json",
          JSON.stringify(validItem()),
        ),
        tarEntry(
          "stalzone-database/ru/items/weapon/assault_rifle/ru01.json",
          JSON.stringify(validItem("ru01")),
        ),
        tarEntry("stalzone-database/README.md", "not an item"),
      ],
      {
        onItem: (item) => {
          collected.push(item.slug);
        },
      },
    );

    expect(result).toMatchObject({
      itemFiles: 2,
      itemsParsed: 2,
      invalidFiles: 0,
      variantFilesSkipped: 0,
    });
    expect(collected).toEqual(["stalzone:global:AbC90", "stalzone:ru:ru01"]);
    expect(result.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.compressedBytes).toBeGreaterThan(0);
    expect(result.expandedBytes).toBeGreaterThan(0);
  });

  it("scans only structurally valid PNG icons and provides backpressure to the caller", async () => {
    const collected: string[] = [];
    const result = await scan2(
      [
        tarEntry(
          "stalzone-database/global/items/weapon/assault_rifle/AbC90.json",
          JSON.stringify(validItem()),
        ),
        tarEntry("stalzone-database/global/icons/weapon/assault_rifle/AbC90.png", validPng()),
      ],
      {
        onIcon: (icon) => {
          collected.push(icon.sourcePath);
        },
      },
    );

    expect(result).toMatchObject({
      itemFiles: 1,
      itemsParsed: 1,
      iconFiles: 1,
      iconsParsed: 1,
      invalidIcons: 0,
    });
    expect(result.iconBytes).toBeGreaterThan(0);
    expect(collected).toEqual(["global/icons/weapon/assault_rifle/AbC90.png"]);
  });

  it("rejects duplicate realm/item IDs even when JSON paths differ", async () => {
    const weapon = JSON.stringify({
      id: "AbC90",
      category: "weapon",
      name: { type: "text", text: "Weapon" },
    });
    const armor = JSON.stringify({
      id: "AbC90",
      category: "armor",
      name: { type: "text", text: "Armor" },
    });
    const result = await scan2([
      tarEntry("stalzone-database/global/items/weapon/AbC90.json", weapon),
      tarEntry("stalzone-database/global/items/armor/AbC90.json", armor),
    ]);
    expect(result).toMatchObject({
      itemFiles: 2,
      itemsParsed: 1,
      invalidFiles: 1,
      samples: [{ id: "AbC90", category: "weapon" }],
      issues: [
        {
          path: "global/items/armor/AbC90.json",
          code: "duplicate_item_slug",
        },
      ],
    });
  });

  it("skips variant JSON without counting it as a primary item", async () => {
    const result = await scan2([
      tarEntry(
        "stalzone-database/global/items/armor/clothes/_variants/AbC90/1.json",
        JSON.stringify(validItem()),
      ),
    ]);

    expect(result).toMatchObject({ itemFiles: 0, itemsParsed: 0, variantFilesSkipped: 1 });
  });

  it("reports invalid item JSON without returning its raw content", async () => {
    const result = await scan2([
      tarEntry("stalzone-database/global/items/weapon/assault_rifle/AbC90.json", "{secret"),
    ]);

    expect(result).toMatchObject({ itemFiles: 1, itemsParsed: 0, invalidFiles: 1 });
    expect(result.issues[0]).toMatchObject({ code: "invalid_json" });
    expect(JSON.stringify(result.issues)).not.toContain("secret");
  });

  it("supports PAX path metadata for long paths", async () => {
    const path = "stalzone-database/global/items/weapon/assault_rifle/AbC90.json";
    const pax = paxRecord("path", path);
    const result = await scan2([
      tarEntry("PaxHeaders/long-name", pax, "x"),
      tarEntry("short.json", JSON.stringify(validItem())),
    ]);

    expect(result.itemsParsed).toBe(1);
    expect(result.samples[0]?.sourcePath).toBe(path.split("/").slice(1).join("/"));
  });

  it("rejects unsafe archive paths instead of attempting extraction", async () => {
    await expect(
      scan2([tarEntry("stalzone-database/global/items/weapon/../../outside.json", "{}")]),
    ).rejects.toMatchObject({ name: "ExboItemArchiveError", code: "unsafe_archive_path" });
  });

  it("rejects duplicate primary item paths", async () => {
    const path = "stalzone-database/global/items/weapon/assault_rifle/AbC90.json";
    const item = JSON.stringify(validItem());
    await expect(scan2([tarEntry(path, item), tarEntry(path, item)])).rejects.toMatchObject({
      code: "duplicate_item_path",
    });
  });

  it("does not allow callers to raise the expanded archive ceiling", async () => {
    await expect(
      scan2([], { maxExpandedBytes: EXBO_ARCHIVE_MAX_EXPANDED_BYTES + 1 }),
    ).rejects.toMatchObject({
      name: "ExboItemArchiveError",
      code: "invalid_scan_options",
    });
  });

  it("enforces entry and expanded-byte limits", async () => {
    const entries = [
      tarEntry("stalzone-database/README.md", "a"),
      tarEntry("stalzone-database/LICENSE", "b"),
    ];
    await expect(scan2(entries, { maxEntries: 1 })).rejects.toMatchObject({
      code: "archive_entry_limit",
    });
    await expect(scan2(entries, { maxExpandedBytes: 512 })).rejects.toMatchObject({
      code: "archive_expanded_size_limit",
    });
  });

  it("rejects invalid header checksums and non-gzip input", async () => {
    const corrupt = tarEntry(
      "stalzone-database/global/items/weapon/assault_rifle/AbC90.json",
      JSON.stringify(validItem()),
    );
    corrupt[0] = 0x58;
    await expect(scan2([corrupt])).rejects.toMatchObject({ code: "invalid_tar_checksum" });
    await expect(scanExboItemTarGz(Readable.from([Buffer.from("not gzip")]))).rejects.toBeDefined();
  });
});
