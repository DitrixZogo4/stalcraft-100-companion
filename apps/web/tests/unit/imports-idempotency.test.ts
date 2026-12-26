import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  IMPORT_PENDING_OPERATION_STORAGE_KEY,
  classifyPendingImportOperationRaw,
  clearPendingImportOperation,
  computeImportContentDigest,
  createImportIdempotencyKey,
  inspectPendingImportOperation,
  isImportIdempotencyKey,
  readPendingImportOperation,
  resolveImportIdempotencyKey,
  writePendingImportOperation,
  type ImportIdempotencyResolution,
  type ImportOperationStorage,
  type PendingImportOperation,
} from "../../lib/imports/idempotency.ts";

function memoryStorage(): ImportOperationStorage & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

function resolvedKey(result: ImportIdempotencyResolution): string {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error("expected a resolved idempotency key");
  }
  return result.idempotencyKey;
}

describe("imports idempotency helpers (unit)", () => {
  it("computes the same SHA-256 digest as the server formula", async () => {
    const content = '{"schemaVersion":1,"kind":"claims","records":[]}';
    for (const format of ["json", "yaml"] as const) {
      const expected = createHash("sha256").update(`${format}\n${content}`, "utf8").digest("hex");
      await expect(computeImportContentDigest(format, content)).resolves.toBe(expected);
    }
    const jsonDigest = await computeImportContentDigest("json", content);
    const yamlDigest = await computeImportContentDigest("yaml", content);
    expect(jsonDigest).not.toBe(yamlDigest);
    expect(await computeImportContentDigest("json", `${content} `)).not.toBe(jsonDigest);
  });

  it("creates valid UUID keys and validates them", () => {
    const key = createImportIdempotencyKey();
    expect(isImportIdempotencyKey(key)).toBe(true);
    expect(key).toBe(key.toLowerCase());
    expect(isImportIdempotencyKey(key.toUpperCase())).toBe(true);
    for (const bad of [null, undefined, 42, "", "not-a-uuid", `${key}x`, key.slice(1)]) {
      expect(isImportIdempotencyKey(bad)).toBe(false);
    }
  });

  it("reuses the pending key for the same format and content and rejects a different file without replacing the record", async () => {
    const storage = memoryStorage();
    const digest = await computeImportContentDigest("json", '{"a":1}');
    const first = resolvedKey(resolveImportIdempotencyKey(storage, "json", digest));
    expect(isImportIdempotencyKey(first)).toBe(true);

    // Retry (also after a page reload: same sessionStorage) keeps the key.
    expect(resolvedKey(resolveImportIdempotencyKey(storage, "json", digest))).toBe(first);
    const pending: PendingImportOperation = {
      idempotencyKey: first,
      format: "json",
      contentDigest: digest,
    };
    expect(readPendingImportOperation(storage)).toEqual(pending);
    const rawBefore = storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY);

    // One active operation only: different content or format is rejected and
    // neither the stored UUID nor its digest are overwritten.
    const otherDigest = await computeImportContentDigest("json", '{"a":2}');
    expect(resolveImportIdempotencyKey(storage, "json", otherDigest)).toEqual({
      ok: false,
      error: "pending_operation_conflict",
    });
    expect(storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY)).toBe(rawBefore);
    const yamlDigest = await computeImportContentDigest("yaml", '{"a":1}');
    expect(resolveImportIdempotencyKey(storage, "yaml", yamlDigest)).toEqual({
      ok: false,
      error: "pending_operation_conflict",
    });
    // Even the same digest string cannot be applied under another format.
    expect(resolveImportIdempotencyKey(storage, "yaml", digest)).toEqual({
      ok: false,
      error: "pending_operation_conflict",
    });
    expect(storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY)).toBe(rawBefore);
    expect(readPendingImportOperation(storage)).toEqual(pending);
  });

  it("inspects absent, valid, corrupted and unavailable stored state without writing", async () => {
    const storage = memoryStorage();
    const digest = await computeImportContentDigest("json", "{}");
    expect(inspectPendingImportOperation(storage)).toEqual({ kind: "none" });
    expect(
      inspectPendingImportOperation({
        getItem: () => {
          throw new Error("storage disabled");
        },
        setItem: storage.setItem,
        removeItem: storage.removeItem,
      }),
    ).toEqual({ kind: "unavailable" });
    expect(inspectPendingImportOperation(null)).toEqual({ kind: "unavailable" });
    expect(classifyPendingImportOperationRaw(null)).toEqual({ kind: "none" });
    expect(classifyPendingImportOperationRaw("{ broken")).toEqual({ kind: "corrupted" });

    const key = resolvedKey(resolveImportIdempotencyKey(storage, "json", digest));
    expect(inspectPendingImportOperation(storage)).toEqual({
      kind: "pending",
      pending: { idempotencyKey: key, format: "json", contentDigest: digest },
    });
  });

  it("closes the operation once the final result is received so a new upload gets a new key", async () => {
    const storage = memoryStorage();
    const digest = await computeImportContentDigest("json", '{"a":1}');
    const first = resolvedKey(resolveImportIdempotencyKey(storage, "json", digest));
    expect(clearPendingImportOperation(storage)).toBe(true);
    expect(readPendingImportOperation(storage)).toBeNull();
    expect(storage.data.size).toBe(0);

    // A new intentional Apply of the same file is a separate operation.
    const second = resolvedKey(resolveImportIdempotencyKey(storage, "json", digest));
    expect(second).not.toBe(first);
    expect(isImportIdempotencyKey(second)).toBe(true);
  });

  it("refuses corrupted or malformed stored state and never replaces or deletes it automatically", async () => {
    const storage = memoryStorage();
    const digest = await computeImportContentDigest("json", "{}");
    const rawValues: string[] = [
      "{ not json",
      JSON.stringify({ idempotencyKey: "not-a-uuid", format: "json", contentDigest: digest }),
      JSON.stringify({ idempotencyKey: randomUUID(), format: "xml", contentDigest: digest }),
      JSON.stringify({ idempotencyKey: randomUUID(), format: "json", contentDigest: "abc" }),
      JSON.stringify({
        idempotencyKey: randomUUID().toUpperCase(),
        format: "json",
        contentDigest: digest.toUpperCase(),
      }),
      JSON.stringify({
        idempotencyKey: randomUUID(),
        format: "json",
        contentDigest: digest,
        extra: true,
      }),
      JSON.stringify({ idempotencyKey: randomUUID(), format: "json" }),
      "null",
      "[]",
    ];

    for (const raw of rawValues) {
      storage.setItem(IMPORT_PENDING_OPERATION_STORAGE_KEY, raw);
      expect(inspectPendingImportOperation(storage)).toEqual({ kind: "corrupted" });
      expect(readPendingImportOperation(storage)).toBeNull();
      expect(resolveImportIdempotencyKey(storage, "json", digest)).toEqual({
        ok: false,
        error: "pending_operation_corrupted",
      });
      // Even a matching in-memory candidate does not overwrite a damaged record.
      expect(
        resolveImportIdempotencyKey(storage, "json", digest, {
          inMemoryPending: {
            idempotencyKey: randomUUID(),
            format: "json",
            contentDigest: digest,
          },
        }),
      ).toEqual({ ok: false, error: "pending_operation_corrupted" });
      expect(storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY), raw).toBe(raw);
    }
  });

  it("fails closed when sessionStorage is unavailable (storage === null)", async () => {
    const digest = await computeImportContentDigest("json", "{}");
    expect(resolveImportIdempotencyKey(null, "json", digest)).toEqual({
      ok: false,
      error: "storage_unavailable",
    });
    // In-memory state never overrides the fail-closed storage requirement.
    expect(
      resolveImportIdempotencyKey(null, "json", digest, {
        inMemoryPending: {
          idempotencyKey: randomUUID(),
          format: "json",
          contentDigest: digest,
        },
      }),
    ).toEqual({ ok: false, error: "storage_unavailable" });
    expect(readPendingImportOperation(null)).toBeNull();
    expect(
      writePendingImportOperation(null, {
        idempotencyKey: randomUUID(),
        format: "json",
        contentDigest: digest,
      }),
    ).toBe(false);
    expect(clearPendingImportOperation(null)).toBe(false);
  });

  it("fails closed when getItem throws and never hands out a key or writes", async () => {
    const digest = await computeImportContentDigest("json", "{}");
    let setCalls = 0;
    let removeCalls = 0;
    const getThrows: ImportOperationStorage = {
      getItem: () => {
        throw new Error("storage disabled");
      },
      setItem: () => {
        setCalls += 1;
      },
      removeItem: () => {
        removeCalls += 1;
      },
    };
    expect(readPendingImportOperation(getThrows)).toBeNull();
    expect(
      resolveImportIdempotencyKey(getThrows, "json", digest, {
        inMemoryPending: {
          idempotencyKey: randomUUID(),
          format: "json",
          contentDigest: digest,
        },
      }),
    ).toEqual({ ok: false, error: "storage_unavailable" });
    expect(setCalls).toBe(0);
    expect(clearPendingImportOperation(getThrows)).toBe(false);
    expect(removeCalls).toBe(1);
  });

  it("fails closed when setItem throws or silently drops the value", async () => {
    const digest = await computeImportContentDigest("json", "{}");
    const memory = memoryStorage();
    const setThrows: ImportOperationStorage = {
      getItem: memory.getItem,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: memory.removeItem,
    };
    expect(resolveImportIdempotencyKey(setThrows, "json", digest)).toEqual({
      ok: false,
      error: "storage_unavailable",
    });
    expect(readPendingImportOperation(setThrows)).toBeNull();
    expect(
      writePendingImportOperation(setThrows, {
        idempotencyKey: randomUUID(),
        format: "json",
        contentDigest: digest,
      }),
    ).toBe(false);

    // A storage whose setItem silently does nothing is not reliable either.
    const silentStorage: ImportOperationStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };
    expect(resolveImportIdempotencyKey(silentStorage, "json", digest)).toEqual({
      ok: false,
      error: "storage_unavailable",
    });

    // A storage whose removeItem throws cannot close the operation.
    const removeThrows: ImportOperationStorage = {
      getItem: memory.getItem,
      setItem: memory.setItem,
      removeItem: () => {
        throw new Error("storage disabled");
      },
    };
    const key = resolvedKey(resolveImportIdempotencyKey(removeThrows, "json", digest));
    expect(isImportIdempotencyKey(key)).toBe(true);
    expect(clearPendingImportOperation(removeThrows)).toBe(false);
  });

  it("reuses the same-tab in-memory pending operation and re-persists it before use", async () => {
    const storage = memoryStorage();
    const digest = await computeImportContentDigest("json", '{"a":1}');
    const first = resolveImportIdempotencyKey(storage, "json", digest);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error("expected a resolved idempotency key");
    }

    // Simulate storage losing the value mid-flight (eviction/clear): the
    // in-memory pending operation of this tab keeps the same key and is
    // written back and verified before the retry is sent.
    clearPendingImportOperation(storage);
    const retry = resolveImportIdempotencyKey(storage, "json", digest, {
      inMemoryPending: first.pending,
    });
    expect(retry).toEqual(first);
    expect(readPendingImportOperation(storage)).toEqual(first.pending);

    // If the candidate cannot be persisted, fail closed instead of silently
    // creating a new operation with a new key.
    const setThrows: ImportOperationStorage = {
      getItem: storage.getItem,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: storage.removeItem,
    };
    clearPendingImportOperation(storage);
    expect(
      resolveImportIdempotencyKey(setThrows, "json", digest, { inMemoryPending: first.pending }),
    ).toEqual({ ok: false, error: "storage_unavailable" });
  });

  it("fails closed when the write cannot be confirmed by reading it back", async () => {
    const digest = await computeImportContentDigest("json", "{}");
    let value: string | null = null;
    let setCalls = 0;
    const truncatingStorage: ImportOperationStorage = {
      getItem: () => value,
      setItem: (_key, serialized) => {
        setCalls += 1;
        // The write "succeeds" but stores something other than what was sent.
        value = serialized.slice(0, -1);
      },
      removeItem: () => {
        value = null;
      },
    };
    expect(resolveImportIdempotencyKey(truncatingStorage, "json", digest)).toEqual({
      ok: false,
      error: "storage_unavailable",
    });
    expect(setCalls).toBe(1);
    expect(value).not.toBeNull();
    expect(readPendingImportOperation(truncatingStorage)).toBeNull();
    expect(inspectPendingImportOperation(truncatingStorage)).toEqual({ kind: "corrupted" });
    // The unconfirmed key was never handed out, and the damaged value stays.
    expect(classifyPendingImportOperationRaw(value)).toEqual({ kind: "corrupted" });
    expect(
      writePendingImportOperation(truncatingStorage, {
        idempotencyKey: randomUUID(),
        format: "json",
        contentDigest: digest,
      }),
    ).toBe(false);

    // A remove that cannot confirm the key is gone does not count as cleared.
    const validRaw = JSON.stringify({
      idempotencyKey: randomUUID(),
      format: "json",
      contentDigest: digest,
    });
    const stickyStorage: ImportOperationStorage = {
      getItem: () => validRaw,
      setItem: () => undefined,
      removeItem: () => undefined,
    };
    expect(clearPendingImportOperation(stickyStorage)).toBe(false);
    expect(stickyStorage.getItem(IMPORT_PENDING_OPERATION_STORAGE_KEY)).toBe(validRaw);
  });

  it("forces a new key when the finished operation could not be cleared from storage", async () => {
    const storage = memoryStorage();
    const digest = await computeImportContentDigest("json", '{"a":1}');
    const first = resolvedKey(resolveImportIdempotencyKey(storage, "json", digest));
    const pending: PendingImportOperation = {
      idempotencyKey: first,
      format: "json",
      contentDigest: digest,
    };
    // removeItem failed, so the old pending value is still in storage; a new
    // intentional import must still get a new key and replace it.
    const second = resolvedKey(
      resolveImportIdempotencyKey(storage, "json", digest, {
        inMemoryPending: pending,
        forceNew: true,
      }),
    );
    expect(second).not.toBe(first);
    expect(readPendingImportOperation(storage)?.idempotencyKey).toBe(second);
  });
});
