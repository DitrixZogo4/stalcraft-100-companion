import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import {
  MANUAL_OWNER_OBSERVATION_CODE,
  MANUAL_OWNER_OBSERVATION_URL,
  SNAPSHOT_DETAIL_PREVIEW_MAX_CHARS,
  SNAPSHOT_LIST_PREVIEW_MAX_CHARS,
  createSource,
  defaultSourcesListQuery,
  getSource,
  getSourceSnapshot,
  listSourceSnapshots,
  listSources,
  parseCreateSourceInput,
  parseUpdateSourceInput,
  updateSource,
  type SourceCreateInput,
  type SourceRecord,
  type SourceUpdateInput,
} from "../../src/index.ts";
import { createTestClient, resetTestDatabase } from "../helpers.ts";

let client: DbClient;
let seedId: string;

const CHECK_VIOLATION = "23514";

function createInput(overrides: Record<string, unknown> = {}): SourceCreateInput {
  const parsed = parseCreateSourceInput({
    code: "it_default_source",
    title: "Integration test source",
    url: "https://example.invalid/feed",
    sourceType: "official_site",
    ...overrides,
  });
  if (!parsed.success) {
    throw new Error(`Invalid fixture create input: ${JSON.stringify(parsed.issues)}`);
  }
  return parsed.data;
}

function updateInput(overrides: Record<string, unknown>): SourceUpdateInput {
  const parsed = parseUpdateSourceInput(overrides);
  if (!parsed.success) {
    throw new Error(`Invalid fixture update input: ${JSON.stringify(parsed.issues)}`);
  }
  return parsed.data;
}

async function createFixtureSource(overrides: Record<string, unknown> = {}): Promise<SourceRecord> {
  const result = await createSource(client, createInput(overrides));
  if (!result.ok) {
    throw new Error(`Failed to create fixture source: ${result.error}`);
  }
  return result.source;
}

async function expectPgError(promise: Promise<unknown>): Promise<{
  code: string | undefined;
  message: string;
}> {
  try {
    await promise;
  } catch (error) {
    const pgError = error as { code?: string; message?: string };
    return { code: pgError.code, message: pgError.message ?? "" };
  }
  throw new Error("Expected the query to fail, but it succeeded.");
}

async function insertSnapshot(snapshot: {
  id: string;
  sourceId: string;
  fetchedAt: string;
  url?: string;
  httpStatus?: number;
  contentHash: string;
  rawObjectKey?: string;
  normalizedText: string | null;
  diffFromPrevious?: unknown;
  idempotencyKey: string;
  createdAt?: string;
}): Promise<void> {
  await client.pool.query(
    `insert into source_snapshots (id, source_id, fetched_at, url, http_status, content_hash,
                                    raw_object_key, normalized_text, diff_from_previous,
                                    idempotency_key, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
    [
      snapshot.id,
      snapshot.sourceId,
      snapshot.fetchedAt,
      snapshot.url ?? "https://example.invalid/fixture-feed",
      snapshot.httpStatus ?? 200,
      snapshot.contentHash,
      snapshot.rawObjectKey ?? "raw/fixture/secret-object-key",
      snapshot.normalizedText,
      snapshot.diffFromPrevious === undefined ? null : JSON.stringify(snapshot.diffFromPrevious),
      snapshot.idempotencyKey,
      snapshot.createdAt ?? snapshot.fetchedAt,
    ],
  );
}

beforeAll(async () => {
  client = await createTestClient();
  await resetTestDatabase(client);
  await applyMigrations(client);
  const seed = await client.pool.query<{ id: string }>("select id from sources where code = $1", [
    MANUAL_OWNER_OBSERVATION_CODE,
  ]);
  const seedRow = seed.rows[0];
  if (!seedRow) {
    throw new Error("Seeded manual_owner_observation source is missing after migrations.");
  }
  seedId = seedRow.id;
});

afterAll(async () => {
  await closeDbClient(client);
});

describe("sources registry service on a freshly migrated database", () => {
  it("exposes the seeded manual source as protected with an empty snapshot history", async () => {
    const page = await listSources(client, defaultSourcesListQuery());
    expect(page.total).toBe(2);
    expect(page.totalPages).toBe(1);
    expect(page.items).toHaveLength(2);
    const seeded = page.items.find((item) => item.id === seedId);
    expect(seeded).toBeDefined();
    expect(seeded?.id).toBe(seedId);
    expect(seeded?.code).toBe(MANUAL_OWNER_OBSERVATION_CODE);
    expect(seeded?.title).toBe("Ручное наблюдение владельца");
    expect(seeded?.url).toBe(MANUAL_OWNER_OBSERVATION_URL);
    expect(seeded?.sourceType).toBe("owner_observation");
    expect(seeded?.tier).toBe(3);
    expect(seeded?.isActive).toBe(true);
    expect(seeded?.isProtected).toBe(true);
    expect(seeded?.licenseNote).toBe(
      "Внутреннее наблюдение владельца; не является официальным подтверждением",
    );
    expect(seeded?.fetchConfigSummary).toEqual({
      adapter: null,
      manual: true,
      timeoutMs: null,
      maxResponseBytes: null,
      maxRedirects: null,
      rateLimitPerMinute: null,
      headerCount: 0,
    });
    expect(seeded?.snapshotCount).toBe(0);
    expect(seeded?.lastCheckedAt).toBeNull();
    expect(seeded?.lastSuccessAt).toBeNull();
    const exbo = page.items.find((item) => item.code === "stalzone_item_database_github");
    expect(exbo).toBeDefined();
    expect(exbo?.isActive).toBe(false);
    expect(exbo?.isProtected).toBe(true);
    expect(exbo?.snapshotCount).toBe(0);

    const byId = await getSource(client, seedId);
    expect(byId).toEqual(seeded);

    const snapshots = await listSourceSnapshots(client, seedId, { page: 1, pageSize: 20 });
    expect(snapshots).toEqual({
      ok: true,
      page: {
        generatedAt: expect.any(String),
        sourceId: seedId,
        query: { page: 1, pageSize: 20 },
        total: 0,
        totalPages: 0,
        items: [],
      },
    });
  });

  it("creates a new source in a safe inactive state without monitor jobs or polling", async () => {
    const result = await createSource(
      client,
      createInput({
        code: "it_created_source",
        title: "  Created integration source  ",
        url: "https://example.invalid/created",
        sourceType: "official_news",
        tier: 1,
        licenseNote: "  Test fixture note  ",
        fetchConfig: {
          adapter: "rss",
          headers: { Authorization: "Bearer fixture-source-secret" },
          timeoutMs: 5000,
          maxRedirects: 2,
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const created = result.source;
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(created.code).toBe("it_created_source");
    expect(created.title).toBe("Created integration source");
    expect(created.url).toBe("https://example.invalid/created");
    expect(created.sourceType).toBe("official_news");
    expect(created.tier).toBe(1);
    expect(created.licenseNote).toBe("Test fixture note");
    expect(created.isActive).toBe(false);
    expect(created.isProtected).toBe(false);
    expect(created.snapshotCount).toBe(0);
    expect(created.lastCheckedAt).toBeNull();
    expect(created.lastSuccessAt).toBeNull();
    expect(created.fetchConfigSummary).toEqual({
      adapter: "feed",
      manual: false,
      timeoutMs: 5000,
      maxResponseBytes: null,
      maxRedirects: 2,
      rateLimitPerMinute: null,
      headerCount: 1,
    });
    expect(Number.isNaN(Date.parse(created.createdAt))).toBe(false);
    expect(Number.isNaN(Date.parse(created.updatedAt))).toBe(false);
    // Header values and raw fetch_config keys are never returned by the service.
    const serialized = JSON.stringify(created);
    expect(serialized).not.toContain("fixture-source-secret");
    expect(serialized).not.toContain("Authorization");
    expect(serialized).not.toContain("Bearer");
    expect(serialized).not.toContain("fetch_config");

    const stored = await client.pool.query<{
      is_active: boolean;
      fetch_config: Record<string, unknown>;
    }>("select is_active, fetch_config from sources where id = $1", [created.id]);
    expect(stored.rows[0]?.is_active).toBe(false);
    expect(stored.rows[0]?.fetch_config).toEqual({
      adapter: "feed",
      headers: { authorization: "Bearer fixture-source-secret" },
      timeoutMs: 5000,
      maxRedirects: 2,
    });

    // Creating a source must not schedule or trigger any polling.
    const jobs = await client.pool.query<{ count: number }>(
      "select count(*)::int as count from monitor_jobs where source_id = $1",
      [created.id],
    );
    expect(jobs.rows[0]?.count).toBe(0);
    const runs = await client.pool.query<{ count: number }>(
      "select count(*)::int as count from job_runs",
    );
    expect(runs.rows[0]?.count).toBe(0);

    const duplicate = await createSource(
      client,
      createInput({ code: "it_created_source", title: "Duplicate attempt" }),
    );
    expect(duplicate).toEqual({ ok: false, error: "source_exists" });
    const count = await client.pool.query<{ count: number }>(
      "select count(*)::int as count from sources where code = $1",
      ["it_created_source"],
    );
    expect(count.rows[0]?.count).toBe(1);
  });

  it("reads and updates editable fields of an ordinary source", async () => {
    const created = await createFixtureSource({
      code: "it_updated_source",
      title: "Before update",
      url: "https://example.invalid/before",
      sourceType: "official_site",
      tier: 4,
    });
    expect(created.isActive).toBe(false);

    const updated = await updateSource(
      client,
      created.id,
      updateInput({
        title: "  After update  ",
        url: "https://example.invalid/after",
        sourceType: "wiki",
        tier: 2,
        licenseNote: "  Updated license note  ",
        fetchConfig: {
          adapter: "http",
          headers: { "X-Test": "updated-value" },
          timeoutMs: 15000,
          maxResponseBytes: 8192,
          maxRedirects: 3,
          rateLimitPerMinute: 45,
        },
        isActive: true,
      }),
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) {
      return;
    }
    const source = updated.source;
    expect(source.id).toBe(created.id);
    expect(source.code).toBe("it_updated_source");
    expect(source.title).toBe("After update");
    expect(source.url).toBe("https://example.invalid/after");
    expect(source.sourceType).toBe("wiki");
    expect(source.tier).toBe(2);
    expect(source.licenseNote).toBe("Updated license note");
    expect(source.isActive).toBe(true);
    expect(source.fetchConfigSummary).toEqual({
      adapter: "http",
      manual: false,
      timeoutMs: 15000,
      maxResponseBytes: 8192,
      maxRedirects: 3,
      rateLimitPerMinute: 45,
      headerCount: 1,
    });
    expect(Date.parse(source.updatedAt)).toBeGreaterThanOrEqual(Date.parse(created.updatedAt));
    expect(source.createdAt).toBe(created.createdAt);

    const stored = await client.pool.query<{ fetch_config: Record<string, unknown> }>(
      "select fetch_config from sources where id = $1",
      [created.id],
    );
    expect(stored.rows[0]?.fetch_config).toEqual({
      adapter: "http",
      headers: { "x-test": "updated-value" },
      timeoutMs: 15000,
      maxResponseBytes: 8192,
      maxRedirects: 3,
      rateLimitPerMinute: 45,
    });

    const readBack = await getSource(client, created.id);
    expect(readBack).toEqual(source);

    // Clearing optional fields and fetch_config works through explicit null/{}.
    const cleared = await updateSource(
      client,
      created.id,
      updateInput({ licenseNote: null, fetchConfig: {} }),
    );
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.source.licenseNote).toBeNull();
      expect(cleared.source.fetchConfigSummary).toEqual({
        adapter: null,
        manual: false,
        timeoutMs: null,
        maxResponseBytes: null,
        maxRedirects: null,
        rateLimitPerMinute: null,
        headerCount: 0,
      });
    }

    const missingId = "0199f0a0-0000-7000-8000-000000003901";
    expect(await getSource(client, missingId)).toBeNull();
    expect(await updateSource(client, missingId, updateInput({ title: "Nobody" }))).toEqual({
      ok: false,
      error: "not_found",
    });
  });

  it("deactivates and reactivates an ordinary source while keeping its data", async () => {
    const created = await createFixtureSource({
      code: "it_toggle_source",
      title: "Toggle source",
      sourceType: "video",
      tier: 3,
    });
    const activated = await updateSource(client, created.id, updateInput({ isActive: true }));
    expect(activated.ok).toBe(true);
    if (activated.ok) {
      expect(activated.source.isActive).toBe(true);
    }

    const deactivated = await updateSource(client, created.id, updateInput({ isActive: false }));
    expect(deactivated.ok).toBe(true);
    if (!deactivated.ok) {
      return;
    }
    expect(deactivated.source.isActive).toBe(false);
    expect(deactivated.source.code).toBe("it_toggle_source");
    expect(deactivated.source.title).toBe("Toggle source");

    const stillThere = await getSource(client, created.id);
    expect(stillThere).not.toBeNull();
    expect(stillThere?.isActive).toBe(false);

    const inactiveList = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "it_toggle_source",
      status: "inactive",
    });
    expect(inactiveList.items.map((item) => item.id)).toEqual([created.id]);
    const activeList = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "it_toggle_source",
      status: "active",
    });
    expect(activeList.total).toBe(0);

    const reactivated = await updateSource(client, created.id, updateInput({ isActive: true }));
    expect(reactivated.ok).toBe(true);
    if (reactivated.ok) {
      expect(reactivated.source.isActive).toBe(true);
    }
    const activeAgain = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "it_toggle_source",
      status: "active",
    });
    expect(activeAgain.items.map((item) => item.id)).toEqual([created.id]);
  });

  it("rejects physical deletion of any ordinary source even through raw SQL", async () => {
    const created = await createFixtureSource({
      code: "it_no_delete_source",
      title: "Cannot be deleted",
      sourceType: "other",
      tier: 4,
    });
    const error = await expectPgError(
      client.pool.query("delete from sources where id = $1", [created.id]),
    );
    expect(error.code).toBe(CHECK_VIOLATION);
    expect(error.message).toMatch(/cannot be deleted physically/i);
    expect(error.message).toContain("it_no_delete_source");
    expect(await getSource(client, created.id)).not.toBeNull();
  });

  it("protects the manual_owner_observation seed from service updates", async () => {
    const before = await getSource(client, seedId);
    expect(before).not.toBeNull();

    const patches: SourceUpdateInput[] = [
      updateInput({ title: "Changed seed title" }),
      updateInput({ url: "https://example.invalid/hijack" }),
      updateInput({ sourceType: "official_site" }),
      updateInput({ tier: 0 }),
      updateInput({ licenseNote: null }),
      updateInput({ fetchConfig: { adapter: "http" } }),
      updateInput({ isActive: false }),
      updateInput({ isActive: true }),
    ];
    for (const patch of patches) {
      const result = await updateSource(client, seedId, patch);
      expect(result, JSON.stringify(patch)).toEqual({ ok: false, error: "protected_source" });
    }

    const after = await getSource(client, seedId);
    expect(after).toEqual(before);
  });

  it("rejects seed deletion and protected field changes at the database level", async () => {
    const deleteError = await expectPgError(
      client.pool.query("delete from sources where id = $1", [seedId]),
    );
    expect(deleteError.code).toBe(CHECK_VIOLATION);
    expect(deleteError.message).toMatch(/cannot be deleted/i);

    const seedBefore = await client.pool.query<{
      url: string;
      fetch_config: unknown;
      is_active: boolean;
    }>("select url, fetch_config, is_active from sources where id = $1", [seedId]);

    const protectedUpdates = [
      "update sources set is_active = false where id = $1",
      "update sources set code = 'seed_renamed' where id = $1",
      "update sources set source_type = 'official_site' where id = $1",
      "update sources set tier = 0 where id = $1",
    ];
    for (const sql of protectedUpdates) {
      const error = await expectPgError(client.pool.query(sql, [seedId]));
      expect(error.code, sql).toBe(CHECK_VIOLATION);
      expect(error.message, sql).toMatch(/cannot be deactivated or have protected fields changed/i);
    }

    const protectedSeedConfigUpdates = [
      "update sources set url = 'https://example.invalid/seed-hijack' where id = $1",
      `update sources set fetch_config = '{"adapter":"http","manual":false}'::jsonb where id = $1`,
    ];
    for (const sql of protectedSeedConfigUpdates) {
      const error = await expectPgError(client.pool.query(sql, [seedId]));
      expect(error.code, sql).toBe(CHECK_VIOLATION);
      expect(error.message, sql).toMatch(/cannot have url or fetch_config changed/i);
    }

    const seedAfter = await client.pool.query<{
      url: string;
      fetch_config: unknown;
      is_active: boolean;
    }>("select url, fetch_config, is_active from sources where id = $1", [seedId]);
    expect(seedAfter.rows[0]).toEqual(seedBefore.rows[0]);
    expect(seedAfter.rows[0]).toEqual({
      url: MANUAL_OWNER_OBSERVATION_URL,
      fetch_config: { manual: true },
      is_active: true,
    });

    const seed = await getSource(client, seedId);
    expect(seed?.code).toBe(MANUAL_OWNER_OBSERVATION_CODE);
    expect(seed?.url).toBe(MANUAL_OWNER_OBSERVATION_URL);
    expect(seed?.sourceType).toBe("owner_observation");
    expect(seed?.tier).toBe(3);
    expect(seed?.isActive).toBe(true);
    expect(seed?.fetchConfigSummary.manual).toBe(true);
  });

  it("rejects TRUNCATE TABLE sources CASCADE at the database level and preserves seed and dependent data", async () => {
    const conn = await client.pool.connect();
    try {
      await conn.query("begin");
      const tempSource = await conn.query<{ id: string }>(
        `insert into sources (code, title, url, source_type, tier, created_at, updated_at)
         values ('it_truncate_guard_source', 'Truncate guard fixture', 'https://example.invalid/truncate-fixture',
                 'other', 4, now(), now())
         returning id`,
      );
      const tempSourceId = tempSource.rows[0]!.id;
      const tempSnapshot = await conn.query<{ id: string }>(
        `insert into source_snapshots
           (source_id, fetched_at, url, http_status, content_hash, raw_object_key, normalized_text,
            idempotency_key, created_at)
         values ($1, now(), 'https://example.invalid/truncate-fixture', 200, 'truncate-fixture-hash',
                 'raw/fixture/truncate-guard', 'truncate fixture text', 'truncate-guard-fixture-key', now())
         returning id`,
        [tempSourceId],
      );
      const tempSnapshotId = tempSnapshot.rows[0]!.id;

      await conn.query("savepoint before_truncate");
      let truncateError: unknown;
      try {
        await conn.query("truncate table sources cascade");
      } catch (error) {
        truncateError = error;
      }
      expect(truncateError).toMatchObject({ code: CHECK_VIOLATION });
      expect((truncateError as Error).message).toMatch(/cannot be truncated/i);

      // Recover from the rejected statement inside the transaction and verify
      // that neither the seed nor dependent fixture rows were removed.
      await conn.query("rollback to savepoint before_truncate");
      const preservedSeed = await conn.query<{
        url: string;
        fetch_config: unknown;
        is_active: boolean;
      }>("select url, fetch_config, is_active from sources where id = $1", [seedId]);
      expect(preservedSeed.rows[0]).toEqual({
        url: MANUAL_OWNER_OBSERVATION_URL,
        fetch_config: { manual: true },
        is_active: true,
      });
      const preservedSource = await conn.query<{ id: string }>(
        "select id from sources where id = $1",
        [tempSourceId],
      );
      expect(preservedSource.rows).toEqual([{ id: tempSourceId }]);
      const preservedSnapshot = await conn.query<{ id: string }>(
        "select id from source_snapshots where id = $1 and source_id = $2",
        [tempSnapshotId, tempSourceId],
      );
      expect(preservedSnapshot.rows).toEqual([{ id: tempSnapshotId }]);
    } finally {
      await conn.query("rollback").catch(() => {});
      conn.release();
    }

    // The final rollback removed the temporary fixtures but kept the seed.
    const seedAfterRollback = await client.pool.query<{ id: string; is_active: boolean }>(
      "select id, is_active from sources where id = $1",
      [seedId],
    );
    expect(seedAfterRollback.rows).toEqual([{ id: seedId, is_active: true }]);
    const leftover = await client.pool.query<{ id: string }>(
      "select id from sources where code = 'it_truncate_guard_source'",
    );
    expect(leftover.rows).toHaveLength(0);
  });
});

describe("sources registry listing, search and pagination", () => {
  const createdIds: Record<string, string> = {};

  beforeAll(async () => {
    const fixtures = [
      {
        code: "listtest_alpha",
        title: "Alpha Official Feed",
        sourceType: "official_site",
        tier: 0,
        fetchConfig: { headers: { "X-Secret": "fixture-list-secret-value" } },
      },
      {
        code: "listtest_beta",
        title: "Beta News",
        sourceType: "official_news",
        tier: 1,
      },
      {
        code: "listtest_gamma",
        title: "Gamma Wiki",
        sourceType: "wiki",
        tier: 2,
      },
    ];
    for (const fixture of fixtures) {
      const created = await createFixtureSource(fixture);
      createdIds[fixture.code] = created.id;
      if (fixture.code === "listtest_beta" || fixture.code === "listtest_gamma") {
        await updateSource(client, created.id, updateInput({ isActive: true }));
      }
    }
  });

  it("filters by search over code and title, ordered by code ascending", async () => {
    const all = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "listtest",
    });
    expect(all.total).toBe(3);
    expect(all.totalPages).toBe(1);
    expect(all.items.map((item) => item.code)).toEqual([
      "listtest_alpha",
      "listtest_beta",
      "listtest_gamma",
    ]);
    expect(all.query).toEqual({
      search: "listtest",
      status: "all",
      page: 1,
      pageSize: 20,
    });

    const byCode = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "listtest_beta",
    });
    expect(byCode.items.map((item) => item.code)).toEqual(["listtest_beta"]);

    const byTitle = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "gamma wiki",
    });
    expect(byTitle.items.map((item) => item.code)).toEqual(["listtest_gamma"]);

    const caseInsensitive = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "LISTTEST",
    });
    expect(caseInsensitive.total).toBe(3);

    // LIKE wildcards in the search term are escaped and matched literally:
    // "%" alone would match everything and "listtest_%" / "listtest_alph_" would
    // match the listtest fixtures if "_" or "%" acted as wildcards.
    for (const wildcard of ["%", "listtest_%", "listtest_alph_", "listtest_al%ha"]) {
      const result = await listSources(client, {
        ...defaultSourcesListQuery(),
        search: wildcard,
      });
      expect(result.total, wildcard).toBe(0);
      expect(result.items, wildcard).toEqual([]);
    }

    // Never expose fetch_config header values through the listing.
    const serialized = JSON.stringify(all);
    expect(serialized).not.toContain("fixture-list-secret-value");
    expect(serialized).not.toContain("X-Secret");
    expect(serialized).not.toContain('fetchConfig"');
  });

  it("filters by active state and combines it with search", async () => {
    const active = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "listtest",
      status: "active",
    });
    expect(active.items.map((item) => item.code)).toEqual(["listtest_beta", "listtest_gamma"]);
    expect(active.total).toBe(2);

    const inactive = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "listtest",
      status: "inactive",
    });
    expect(inactive.items.map((item) => item.code)).toEqual(["listtest_alpha"]);
    expect(inactive.total).toBe(1);

    const activeWithMismatch = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "listtest_alpha",
      status: "active",
    });
    expect(activeWithMismatch.total).toBe(0);
    expect(activeWithMismatch.totalPages).toBe(0);
    expect(activeWithMismatch.items).toEqual([]);
  });

  it("paginates stably without duplicates or gaps and handles out-of-range pages", async () => {
    const seen: string[] = [];
    for (const pageNumber of [1, 2]) {
      const page = await listSources(client, {
        ...defaultSourcesListQuery(),
        search: "listtest",
        page: pageNumber,
        pageSize: 2,
      });
      expect(page.total).toBe(3);
      expect(page.totalPages).toBe(2);
      expect(page.query.page).toBe(pageNumber);
      expect(page.query.pageSize).toBe(2);
      expect(page.items.map((item) => item.id)).toEqual(
        pageNumber === 1
          ? [createdIds.listtest_alpha, createdIds.listtest_beta]
          : [createdIds.listtest_gamma],
      );
      seen.push(...page.items.map((item) => item.id));
    }
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);

    const outOfRange = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "listtest",
      page: 3,
      pageSize: 2,
    });
    expect(outOfRange.total).toBe(3);
    expect(outOfRange.totalPages).toBe(2);
    expect(outOfRange.items).toEqual([]);

    const onePerPage = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "listtest",
      page: 2,
      pageSize: 1,
    });
    expect(onePerPage.totalPages).toBe(3);
    expect(onePerPage.items.map((item) => item.id)).toEqual([createdIds.listtest_beta]);
  });
});

describe("source_snapshots read-only history", () => {
  const sourceIds = {
    a: "0199f0a0-0000-7000-8000-000000003301",
    b: "0199f0a0-0000-7000-8000-000000003302",
    c: "0199f0a0-0000-7000-8000-000000003303",
    empty: "0199f0a0-0000-7000-8000-000000003304",
  } as const;

  const snapshotIds = {
    aOld: "0199f0a0-0000-7000-8000-000000003201",
    aLong: "0199f0a0-0000-7000-8000-000000003202",
    aControl: "0199f0a0-0000-7000-8000-000000003203",
    bOnly: "0199f0a0-0000-7000-8000-000000003211",
    cHuge: "0199f0a0-0000-7000-8000-000000003221",
  } as const;

  const LONG_TEXT = "A".repeat(450);
  // PostgreSQL text cannot contain NUL (0x00); other control characters are sanitized in previews.
  const CONTROL_TEXT = "Line1\r\nLine2\u0001Line3\u000bTab";
  const HUGE_TEXT = "D".repeat(4200);
  const SECRET_RAW_KEY = "raw/secret-bucket/fixture-object-key";
  const SECRET_DIFF = "fixture-diff-secret";

  async function insertSourceRow(id: string, code: string, title: string): Promise<void> {
    await client.pool.query(
      `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active,
                            created_at, updated_at)
       values ($1, $2, $3, 'https://example.invalid/snapshots', 'official_site', 1, '{}'::jsonb,
               false, '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z')`,
      [id, code, title],
    );
  }

  beforeAll(async () => {
    await insertSourceRow(sourceIds.a, "snaptest_source_a", "Snapshot fixture source A");
    await insertSourceRow(sourceIds.b, "snaptest_source_b", "Snapshot fixture source B");
    await insertSourceRow(sourceIds.c, "snaptest_source_c", "Snapshot fixture source C");
    await insertSourceRow(
      sourceIds.empty,
      "snaptest_source_empty",
      "Snapshot fixture source empty",
    );

    await insertSnapshot({
      id: snapshotIds.aOld,
      sourceId: sourceIds.a,
      fetchedAt: "2026-03-10T08:00:00.000Z",
      url: "https://example.invalid/a/old",
      httpStatus: 304,
      contentHash: "hash-a-old",
      rawObjectKey: SECRET_RAW_KEY,
      normalizedText: null,
      idempotencyKey: "fixture:snap:a:old",
      createdAt: "2026-03-10T08:00:01.000Z",
    });
    await insertSnapshot({
      id: snapshotIds.aLong,
      sourceId: sourceIds.a,
      fetchedAt: "2026-03-12T10:30:00.000Z",
      url: "https://example.invalid/a/long",
      httpStatus: 200,
      contentHash: "hash-a-long",
      rawObjectKey: SECRET_RAW_KEY,
      normalizedText: LONG_TEXT,
      diffFromPrevious: { secret: SECRET_DIFF },
      idempotencyKey: "fixture:snap:a:long",
      createdAt: "2026-03-12T10:30:02.000Z",
    });
    await insertSnapshot({
      id: snapshotIds.aControl,
      sourceId: sourceIds.a,
      fetchedAt: "2026-03-12T10:30:00.000Z",
      url: "https://example.invalid/a/control",
      httpStatus: 200,
      contentHash: "hash-a-control",
      rawObjectKey: SECRET_RAW_KEY,
      normalizedText: CONTROL_TEXT,
      idempotencyKey: "fixture:snap:a:control",
      createdAt: "2026-03-12T10:30:03.000Z",
    });
    await insertSnapshot({
      id: snapshotIds.bOnly,
      sourceId: sourceIds.b,
      fetchedAt: "2026-03-13T09:00:00.000Z",
      url: "https://example.invalid/b/only",
      httpStatus: 503,
      contentHash: "hash-b-only",
      rawObjectKey: SECRET_RAW_KEY,
      normalizedText: "Source B content",
      idempotencyKey: "fixture:snap:b:only",
    });
    await insertSnapshot({
      id: snapshotIds.cHuge,
      sourceId: sourceIds.c,
      fetchedAt: "2026-03-14T09:00:00.000Z",
      url: "https://example.invalid/c/huge",
      httpStatus: 200,
      contentHash: "hash-c-huge",
      rawObjectKey: SECRET_RAW_KEY,
      normalizedText: HUGE_TEXT,
      idempotencyKey: "fixture:snap:c:huge",
    });
  });

  it("lists snapshots of one source newest first with safe bounded previews", async () => {
    const result = await listSourceSnapshots(client, sourceIds.a, { page: 1, pageSize: 2 });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const page = result.page;
    expect(page.sourceId).toBe(sourceIds.a);
    expect(page.query).toEqual({ page: 1, pageSize: 2 });
    expect(page.total).toBe(3);
    expect(page.totalPages).toBe(2);
    expect(page.items).toHaveLength(2);
    // Newest fetched_at first; equal fetched_at ordered by id descending.
    expect(page.items.map((item) => item.id)).toEqual([snapshotIds.aControl, snapshotIds.aLong]);

    const [control, long] = page.items;
    expect(control).toMatchObject({
      id: snapshotIds.aControl,
      sourceId: sourceIds.a,
      fetchedAt: "2026-03-12T10:30:00.000Z",
      url: "https://example.invalid/a/control",
      httpStatus: 200,
      contentHash: "hash-a-control",
      preview: "Line1\nLine2 Line3 Tab",
      previewTruncated: false,
      normalizedTextLength: 22,
      createdAt: "2026-03-12T10:30:03.000Z",
    });
    expect(long).toMatchObject({
      id: snapshotIds.aLong,
      sourceId: sourceIds.a,
      fetchedAt: "2026-03-12T10:30:00.000Z",
      url: "https://example.invalid/a/long",
      httpStatus: 200,
      contentHash: "hash-a-long",
      preview: "A".repeat(SNAPSHOT_LIST_PREVIEW_MAX_CHARS),
      previewTruncated: true,
      normalizedTextLength: 450,
      createdAt: "2026-03-12T10:30:02.000Z",
    });

    const serialized = JSON.stringify(result);
    for (const forbidden of [
      SECRET_RAW_KEY,
      SECRET_DIFF,
      "fixture:snap:",
      "raw_object_key",
      "rawObjectKey",
      "idempotency_key",
      "idempotencyKey",
      "diff_from_previous",
      "diffFromPrevious",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    const secondPage = await listSourceSnapshots(client, sourceIds.a, { page: 2, pageSize: 2 });
    expect(secondPage.ok).toBe(true);
    if (secondPage.ok) {
      expect(secondPage.page.total).toBe(3);
      expect(secondPage.page.totalPages).toBe(2);
      expect(secondPage.page.items).toHaveLength(1);
      expect(secondPage.page.items[0]).toMatchObject({
        id: snapshotIds.aOld,
        fetchedAt: "2026-03-10T08:00:00.000Z",
        url: "https://example.invalid/a/old",
        httpStatus: 304,
        contentHash: "hash-a-old",
        preview: null,
        previewTruncated: false,
        normalizedTextLength: null,
        createdAt: "2026-03-10T08:00:01.000Z",
      });
    }

    const outOfRange = await listSourceSnapshots(client, sourceIds.a, { page: 3, pageSize: 2 });
    expect(outOfRange.ok).toBe(true);
    if (outOfRange.ok) {
      expect(outOfRange.page.total).toBe(3);
      expect(outOfRange.page.totalPages).toBe(2);
      expect(outOfRange.page.items).toEqual([]);
    }
  });

  it("returns an explicit empty history for a source without snapshots and 404 for unknown sources", async () => {
    const empty = await listSourceSnapshots(client, sourceIds.empty, { page: 1, pageSize: 20 });
    expect(empty).toEqual({
      ok: true,
      page: {
        generatedAt: expect.any(String),
        sourceId: sourceIds.empty,
        query: { page: 1, pageSize: 20 },
        total: 0,
        totalPages: 0,
        items: [],
      },
    });

    const unknown = await listSourceSnapshots(client, "0199f0a0-0000-7000-8000-000000003999", {
      page: 1,
      pageSize: 20,
    });
    expect(unknown).toEqual({ ok: false, error: "not_found" });
  });

  it("returns snapshot details only for the requested source and bounds the detail preview", async () => {
    const detail = await getSourceSnapshot(client, sourceIds.a, snapshotIds.aLong);
    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({
      id: snapshotIds.aLong,
      sourceId: sourceIds.a,
      fetchedAt: "2026-03-12T10:30:00.000Z",
      url: "https://example.invalid/a/long",
      httpStatus: 200,
      contentHash: "hash-a-long",
      preview: "A".repeat(450),
      previewTruncated: false,
      normalizedTextLength: 450,
    });
    expect(detail?.preview).not.toBeNull();
    expect(detail?.preview?.length).toBe(450);

    const hugeList = await listSourceSnapshots(client, sourceIds.c, { page: 1, pageSize: 20 });
    expect(hugeList.ok).toBe(true);
    if (hugeList.ok) {
      expect(hugeList.page.items[0]).toMatchObject({
        id: snapshotIds.cHuge,
        preview: "D".repeat(SNAPSHOT_LIST_PREVIEW_MAX_CHARS),
        previewTruncated: true,
        normalizedTextLength: 4200,
      });
    }
    const hugeDetail = await getSourceSnapshot(client, sourceIds.c, snapshotIds.cHuge);
    expect(hugeDetail).not.toBeNull();
    expect(hugeDetail?.preview).toBe("D".repeat(SNAPSHOT_DETAIL_PREVIEW_MAX_CHARS));
    expect(hugeDetail?.previewTruncated).toBe(true);
    expect(hugeDetail?.normalizedTextLength).toBe(4200);
    expect(JSON.stringify(hugeDetail)).not.toContain(SECRET_RAW_KEY);

    // A snapshot id from another source must not resolve through a different sourceId (no IDOR).
    expect(await getSourceSnapshot(client, sourceIds.b, snapshotIds.aLong)).toBeNull();
    expect(await getSourceSnapshot(client, sourceIds.a, snapshotIds.bOnly)).toBeNull();
    expect(
      await getSourceSnapshot(client, sourceIds.a, "0199f0a0-0000-7000-8000-000000003999"),
    ).toBeNull();
    expect(
      await getSourceSnapshot(client, "0199f0a0-0000-7000-8000-000000003999", snapshotIds.aLong),
    ).toBeNull();

    // Listing source B never leaks snapshots of source A.
    const sourceB = await listSourceSnapshots(client, sourceIds.b, { page: 1, pageSize: 20 });
    expect(sourceB.ok).toBe(true);
    if (sourceB.ok) {
      expect(sourceB.page.items.map((item) => item.id)).toEqual([snapshotIds.bOnly]);
    }
  });

  it("keeps source_snapshots append-only: direct UPDATE and DELETE are rejected by the trigger", async () => {
    const updateError = await expectPgError(
      client.pool.query("update source_snapshots set http_status = 500 where id = $1", [
        snapshotIds.aLong,
      ]),
    );
    expect(updateError.code).toBe(CHECK_VIOLATION);
    expect(updateError.message).toMatch(/append-only/i);
    expect(updateError.message).toMatch(/UPDATE is not allowed/i);

    const deleteError = await expectPgError(
      client.pool.query("delete from source_snapshots where id = $1", [snapshotIds.aLong]),
    );
    expect(deleteError.code).toBe(CHECK_VIOLATION);
    expect(deleteError.message).toMatch(/append-only/i);
    expect(deleteError.message).toMatch(/DELETE is not allowed/i);

    const unchanged = await getSourceSnapshot(client, sourceIds.a, snapshotIds.aLong);
    expect(unchanged?.httpStatus).toBe(200);
    const count = await client.pool.query<{ count: number }>(
      "select count(*)::int as count from source_snapshots where source_id = $1",
      [sourceIds.a],
    );
    expect(count.rows[0]?.count).toBe(3);

    // A source that has snapshots still cannot be physically deleted.
    const sourceDeleteError = await expectPgError(
      client.pool.query("delete from sources where id = $1", [sourceIds.a]),
    );
    expect(sourceDeleteError.code).toBe(CHECK_VIOLATION);
    expect(sourceDeleteError.message).toMatch(/cannot be deleted physically/i);
    expect(await getSource(client, sourceIds.a)).not.toBeNull();
  });

  it("counts snapshots per source in the registry listing", async () => {
    const result = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "snaptest_source_a",
    });
    expect(result.total).toBe(1);
    expect(result.items[0]?.snapshotCount).toBe(3);
    expect(result.items[0]?.isActive).toBe(false);

    const sourceC = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "snaptest_source_c",
    });
    expect(sourceC.items[0]?.snapshotCount).toBe(1);

    const empty = await listSources(client, {
      ...defaultSourcesListQuery(),
      search: "snaptest_source_empty",
    });
    expect(empty.items[0]?.snapshotCount).toBe(0);
  });
});
