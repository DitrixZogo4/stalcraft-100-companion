import { gzipSync } from "node:zlib";
import type { DbClient } from "@stalcraft/db/client";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  EXBO_ITEM_ARCHIVE_URL_PREFIX,
  EXBO_ITEM_COMMIT_API_URL,
  applyExboItemDatabase,
  ExboItemImportError,
  previewExboItemSource,
  type ExboItemImportTransport,
  type ExboItemSourceRecord,
  type ExboItemImportPreview,
} from "../../src/items/exbo-import.ts";

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

function tarEntry(path: string, content: string): Buffer {
  const body = Buffer.from(content, "utf8");
  const header = Buffer.alloc(512);
  header.write(path, 0, 100, "utf8");
  header.write(octal(0o644, 8), 100, 8, "ascii");
  header.write(octal(0, 8), 108, 8, "ascii");
  header.write(octal(0, 8), 116, 8, "ascii");
  header.write(octal(body.byteLength, 12), 124, 12, "ascii");
  header.write(octal(1_700_000_000, 12), 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header[156] = "0".charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  const padding = Buffer.alloc((512 - (body.byteLength % 512)) % 512);
  return Buffer.concat([header, body, padding]);
}

function archiveBuffer(): Buffer {
  const item = {
    id: "AbC90",
    category: "weapon/assault_rifle",
    color: "RANK_VETERAN",
    name: {
      type: "translation",
      key: "item.example.name",
      args: {},
      lines: { ru: "Тестовое оружие", en: "Test weapon" },
    },
    infoBlocks: [],
  };
  return gzipSync(
    Buffer.concat([
      tarEntry(
        "stalzone-database/global/items/weapon/assault_rifle/AbC90.json",
        JSON.stringify(item),
      ),
      Buffer.alloc(1024),
    ]),
  );
}

function source(overrides: Partial<ExboItemSourceRecord> = {}): ExboItemSourceRecord {
  return {
    id: "0199f0a0-0000-7000-8000-000000000001",
    code: "stalzone_item_database_github",
    title: "EXBO: база предметов STALZONE (GitHub)",
    url: EXBO_ITEM_COMMIT_API_URL,
    source_type: "official_site",
    tier: 0,
    fetch_config: {
      adapter: "http",
      timeoutMs: 15_000,
      maxResponseBytes: 1_048_576,
      maxRedirects: 2,
      rateLimitPerMinute: 1,
    },
    is_active: false,
    ...overrides,
  };
}

function makeTransport(overrides: Partial<ExboItemImportTransport> = {}): ExboItemImportTransport {
  return {
    fetchCommitMetadata: vi.fn(async () => ({
      finalUrl: EXBO_ITEM_COMMIT_API_URL,
      status: 200,
      body: Buffer.from(
        JSON.stringify({
          sha: "516f784d1ddc3e69b3d7311424383a32751b914d",
          commit: { author: { date: "2026-12-26T12:00:00Z" } },
        }),
      ),
    })),
    fetchArchive: vi.fn(async () => ({
      finalUrl: `${EXBO_ITEM_ARCHIVE_URL_PREFIX}516f784d1ddc3e69b3d7311424383a32751b914d`,
      status: 200,
      body: Readable.from([archiveBuffer()]),
    })),
    ...overrides,
  };
}

describe("EXBO item import preview (T-206)", () => {
  it("pins the archive to the fetched commit SHA and returns counts without writing", async () => {
    const fetcher = makeTransport();
    const result = await previewExboItemSource(source(), fetcher);

    expect(result).toMatchObject({
      sourceCode: "stalzone_item_database_github",
      upstreamCommitSha: "516f784d1ddc3e69b3d7311424383a32751b914d",
      upstreamCommittedAt: "2026-12-26T12:00:00.000Z",
      itemFiles: 1,
      itemsParsed: 1,
      invalidFiles: 0,
      canApply: true,
    });
    expect(result.samples[0]?.id).toBe("AbC90");
    expect(fetcher.fetchCommitMetadata).toHaveBeenCalledWith(
      EXBO_ITEM_COMMIT_API_URL,
      expect.objectContaining({ maxResponseBytes: 1_048_576, rateLimitPerMinute: 1 }),
    );
    expect(fetcher.fetchArchive).toHaveBeenCalledWith(
      `${EXBO_ITEM_ARCHIVE_URL_PREFIX}516f784d1ddc3e69b3d7311424383a32751b914d`,
      expect.objectContaining({ rateLimitPerMinute: 1 }),
    );
  });

  it("applies the exact preview into immutable source-linked revisions in one transaction", async () => {
    const fetcher = makeTransport();
    const preview = await previewExboItemSource(source(), fetcher);
    const revisionInsert: { sql: string; values: unknown[] }[] = [];
    const transaction: string[] = [];
    const connection = {
      query: vi.fn(async (sql: string, values: unknown[] = []) => {
        transaction.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
        if (sql.includes("insert into items")) {
          return { rows: [{ id: "0199f0a0-0000-7000-8000-000000000101" }], rowCount: 1 };
        }
        if (sql.includes("select id from items where slug")) {
          return { rows: [{ id: "0199f0a0-0000-7000-8000-000000000101" }], rowCount: 1 };
        }
        if (sql.includes("select id, archived_at")) {
          return {
            rows: [{ id: "0199f0a0-0000-7000-8000-000000000101", archived_at: null }],
            rowCount: 1,
          };
        }
        if (sql.includes("source_payload IS NOT DISTINCT FROM")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("max(revision_no)")) {
          return {
            rows: [{ max_revision_no: null, has_foreign_source: false }],
            rowCount: 1,
          };
        }
        if (sql.includes("insert into item_revisions")) {
          revisionInsert.push({ sql, values });
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn(async () => ({ rows: [source()], rowCount: 1 })),
      connect: vi.fn(async () => connection),
    };
    const client = { pool } as unknown as DbClient;
    const storage = { putObject: vi.fn(async () => undefined), getObject: vi.fn() };

    const result = await applyExboItemDatabase(client, preview, storage, fetcher);

    expect(result).toMatchObject({
      itemsCreated: 1,
      revisionsCreated: 1,
      itemsUnchanged: 0,
      iconsStored: 0,
      upstreamCommitSha: preview.upstreamCommitSha,
      archiveSha256: preview.archiveSha256,
    });
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(transaction).toEqual([
      "begin",
      "insert into items",
      "select pg_advisory_xact_lock(hashtext('stalcraft.revision'), hashtext($1::text))",
      "select id, archived_at",
      "select id, revision_no,",
      "select max(revision_no)::int as",
      "insert into item_revisions",
      "commit",
    ]);
    expect(connection.query).toHaveBeenCalledWith(
      expect.stringContaining("pg_advisory_xact_lock(hashtext('stalcraft.revision')"),
      ["item:0199f0a0-0000-7000-8000-000000000101"],
    );
    expect(revisionInsert).toHaveLength(1);
    const [sql, values] = [revisionInsert[0]!.sql, revisionInsert[0]!.values];
    expect(sql).toContain(
      "external_id, realm, category, source_path, upstream_commit_sha, source_payload",
    );
    expect(values).toEqual(
      expect.arrayContaining([
        "AbC90",
        "global",
        "weapon/assault_rifle",
        "global/items/weapon/assault_rifle/AbC90.json",
        preview.upstreamCommitSha,
      ]),
    );
    expect(JSON.parse(String(values[12]))).toMatchObject({
      id: "AbC90",
      category: "weapon/assault_rifle",
      color: "RANK_VETERAN",
    });
    expect(storage.putObject).not.toHaveBeenCalled();
    expect(connection.release).toHaveBeenCalledTimes(1);
  });

  it("does not adopt an item whose historical revisions belong to another source", async () => {
    const fetcher = makeTransport();
    const preview = await previewExboItemSource(source(), fetcher);
    const transaction: string[] = [];
    const revisionInsert = vi.fn();
    const connection = {
      query: vi.fn(async (sql: string) => {
        transaction.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
        if (sql.includes("insert into items")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("select id from items where slug")) {
          return { rows: [{ id: "0199f0a0-0000-7000-8000-000000000101" }], rowCount: 1 };
        }
        if (sql.includes("select id, archived_at")) {
          return {
            rows: [{ id: "0199f0a0-0000-7000-8000-000000000101", archived_at: null }],
            rowCount: 1,
          };
        }
        if (sql.includes("source_payload IS NOT DISTINCT FROM")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("bool_or(source_id <>")) {
          return {
            rows: [{ max_revision_no: 2, has_foreign_source: true }],
            rowCount: 1,
          };
        }
        if (sql.includes("insert into item_revisions")) {
          revisionInsert();
        }
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn(async () => ({ rows: [source()], rowCount: 1 })),
      connect: vi.fn(async () => connection),
    };
    const client = { pool } as unknown as DbClient;
    const storage = { putObject: vi.fn(async () => undefined), getObject: vi.fn() };

    await expect(applyExboItemDatabase(client, preview, storage, fetcher)).rejects.toMatchObject({
      name: "ExboItemImportError",
      code: "item_source_conflict",
    });
    expect(revisionInsert).not.toHaveBeenCalled();
    expect(transaction.at(-1)).toBe("rollback");
    expect(connection.release).toHaveBeenCalledTimes(1);
  });

  it("rejects foreign historical revisions even when the current revision belongs to EXBO", async () => {
    const fetcher = makeTransport();
    const preview = await previewExboItemSource(source(), fetcher);
    const transaction: string[] = [];
    const revisionInsert = vi.fn();
    const connection = {
      query: vi.fn(async (sql: string) => {
        transaction.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
        if (sql.includes("insert into items")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("select id from items where slug")) {
          return { rows: [{ id: "0199f0a0-0000-7000-8000-000000000101" }], rowCount: 1 };
        }
        if (sql.includes("select id, archived_at")) {
          return {
            rows: [{ id: "0199f0a0-0000-7000-8000-000000000101", archived_at: null }],
            rowCount: 1,
          };
        }
        if (sql.includes("source_payload IS NOT DISTINCT FROM")) {
          return {
            rows: [
              {
                id: "0199f0a0-0000-7000-8000-000000000201",
                revision_no: 3,
                source_id: source().id,
                name: "Older EXBO revision",
                item_type: "weapon",
                icon_object_key: null,
                description: null,
                external_id: "AbC90",
                realm: "global",
                category: "weapon/assault_rifle",
                source_path: "global/items/weapon/assault_rifle/AbC90.json",
                source_payload_matches: false,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("bool_or(source_id <>")) {
          return {
            rows: [{ max_revision_no: 3, has_foreign_source: true }],
            rowCount: 1,
          };
        }
        if (sql.includes("update item_revisions set is_current = false")) {
          throw new Error("The importer must reject before changing the current revision.");
        }
        if (sql.includes("insert into item_revisions")) {
          revisionInsert();
        }
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn(async () => ({ rows: [source()], rowCount: 1 })),
      connect: vi.fn(async () => connection),
    };
    const client = { pool } as unknown as DbClient;
    const storage = { putObject: vi.fn(async () => undefined), getObject: vi.fn() };

    await expect(applyExboItemDatabase(client, preview, storage, fetcher)).rejects.toMatchObject({
      name: "ExboItemImportError",
      code: "item_source_conflict",
    });
    expect(revisionInsert).not.toHaveBeenCalled();
    expect(transaction.at(-1)).toBe("rollback");
    expect(connection.release).toHaveBeenCalledTimes(1);
  });

  it("rejects a changed pinned archive before opening a database transaction", async () => {
    const fetcher = makeTransport();
    const preview = await previewExboItemSource(source(), fetcher);
    const pool = {
      query: vi.fn(async () => ({ rows: [source()], rowCount: 1 })),
      connect: vi.fn(),
    };
    const client = { pool } as unknown as DbClient;
    const storage = { putObject: vi.fn(async () => undefined), getObject: vi.fn() };
    const changedPreview: ExboItemImportPreview = {
      ...preview,
      archiveSha256: "a".repeat(64),
    };

    await expect(
      applyExboItemDatabase(client, changedPreview, storage, fetcher),
    ).rejects.toMatchObject({
      name: "ExboItemImportError",
      code: "archive_changed",
    });
    expect(pool.connect).not.toHaveBeenCalled();
    expect(storage.putObject).not.toHaveBeenCalled();
  });

  it("refuses an active source so preview never silently enables a scheduled feed", async () => {
    await expect(
      previewExboItemSource(source({ is_active: true }), makeTransport()),
    ).rejects.toMatchObject({ name: "ExboItemImportError", code: "source_not_inactive" });
  });

  it("refuses source registry URL or tier changes", async () => {
    await expect(
      previewExboItemSource(source({ url: "https://example.invalid/" }), makeTransport()),
    ).rejects.toMatchObject({ code: "source_url_mismatch" });
    await expect(previewExboItemSource(source({ tier: 1 }), makeTransport())).rejects.toMatchObject(
      { code: "source_not_official" },
    );
  });

  it("rejects a redirected commit endpoint outside api.github.com", async () => {
    const fetcher = makeTransport({
      fetchCommitMetadata: async () => ({
        finalUrl: "https://example.invalid/commit.json",
        status: 200,
        body: Buffer.from("{}"),
      }),
    });
    await expect(previewExboItemSource(source(), fetcher)).rejects.toMatchObject({
      code: "upstream_host_mismatch",
    });
  });

  it("rejects an archive redirected outside codeload.github.com", async () => {
    const fetcher = makeTransport({
      fetchArchive: async () => ({
        finalUrl: "https://example.invalid/archive.tar.gz",
        status: 200,
        body: Readable.from([archiveBuffer()]),
      }),
    });
    await expect(previewExboItemSource(source(), fetcher)).rejects.toMatchObject({
      code: "archive_host_mismatch",
    });
  });

  it("destroys archive streams when GitHub redirects outside the pinned codeload endpoint", async () => {
    const body = Readable.from([archiveBuffer()]);
    const fetcher = makeTransport({
      fetchArchive: vi.fn(async () => ({
        finalUrl:
          "https://evil.invalid/EXBO-Studio/stalzone-database.tar.gz/516f784d1ddc3e69b3d7311424383a32751b914d",
        status: 200,
        body,
      })),
    });
    await expect(previewExboItemSource(source(), fetcher)).rejects.toMatchObject({
      name: "ExboItemImportError",
      code: "archive_host_mismatch",
    });
    expect(body.destroyed).toBe(true);
  });

  it("pins the reviewed one-request-per-minute source policy", async () => {
    const fetcher = makeTransport();
    await expect(
      previewExboItemSource(
        source({
          fetch_config: {
            adapter: "http",
            timeoutMs: 15_000,
            maxResponseBytes: 1_048_576,
            maxRedirects: 2,
            rateLimitPerMinute: 600,
          },
        }),
        fetcher,
      ),
    ).rejects.toMatchObject({ code: "source_config_invalid" });
    expect(fetcher.fetchCommitMetadata).not.toHaveBeenCalled();
  });

  it("does not allow malformed commit metadata or an invalid fetch config", async () => {
    const badMetadata = makeTransport({
      fetchCommitMetadata: async () => ({
        finalUrl: EXBO_ITEM_COMMIT_API_URL,
        status: 200,
        body: Buffer.from(JSON.stringify({ sha: "not-a-sha" })),
      }),
    });
    await expect(previewExboItemSource(source(), badMetadata)).rejects.toBeInstanceOf(
      ExboItemImportError,
    );
    await expect(
      previewExboItemSource(source({ fetch_config: { adapter: "ftp" } }), makeTransport()),
    ).rejects.toMatchObject({ code: "source_config_invalid" });
  });
});
