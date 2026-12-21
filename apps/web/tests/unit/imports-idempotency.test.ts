import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  IMPORT_PENDING_OPERATION_STORAGE_KEY,
  clearPendingImportOperation,
  computeImportContentDigest,
  createImportIdempotencyKey,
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

  it("reuses the pending key for the same format and content and starts a new key otherwise", async () => {
    const storage = memoryStorage();
    const digest = await computeImportContentDigest("json", '{"a":1}');
    const first = resolvedKey(resolveImportIdempotencyKey(storage, "json", digest));
    expect(isImportIdempotencyKey(first)).toBe(true);

    // Retry (also after a page reload: same sessionStorage) keeps the key.
    expect(resolvedKey(resolveImportIdempotencyKey(storage, "json", digest))).toBe(first);
    expect(readPendingImportOperation(storage)).toEqual({
      idempotencyKey: first,
      format: "json",
      contentDigest: digest,
    });

    // Different content or format is a different operation with a new key.
    const otherDigest = await computeImportContentDigest("json", '{"a":2}');
    const second = resolvedKey(resolveImportIdempotencyKey(storage, "json", otherDigest));
    expect(second).not.toBe(first);
    const yamlDigest = await computeImportContentDigest("yaml", '{"a":2}');
    const third = resolvedKey(resolveImportIdempotencyKey(storage, "yaml", yamlDigest));
    expect(third).not.toBe(second);
    expect(readPendingImportOperation(storage)?.idempotencyKey).toBe(third);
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

  it("ignores corrupted or malformed stored state and replaces it with a valid key", async () => {
    const storage = memoryStorage();
    const digest = await computeImportContentDigest("json", "{}");

    storage.setItem(IMPORT_PENDING_OPERATION_STORAGE_KEY, "{ not json");
    expect(readPendingImportOperation(storage)).toBeNull();

    storage.setItem(
      IMPORT_PENDING_OPERATION_STORAGE_KEY,
      JSON.stringify({ idempotencyKey: "not-a-uuid", format: "json", contentDigest: digest }),
    );
    expect(readPendingImportOperation(storage)).toBeNull();

    storage.setItem(
      IMPORT_PENDING_OPERATION_STORAGE_KEY,
      JSON.stringify({ idempotencyKey: randomUUID(), format: "xml", contentDigest: digest }),
    );
    expect(readPendingImportOperation(storage)).toBeNull();

    storage.setItem(
      IMPORT_PENDING_OPERATION_STORAGE_KEY,
      JSON.stringify({ idempotencyKey: randomUUID(), format: "json", contentDigest: "abc" }),
    );
    expect(readPendingImportOperation(storage)).toBeNull();

    // Malformed state is replaced by a fresh valid key on the next resolve.
    const fresh = resolvedKey(resolveImportIdempotencyKey(storage, "json", digest));
    expect(readPendingImportOperation(storage)?.idempotencyKey).toBe(fresh);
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
