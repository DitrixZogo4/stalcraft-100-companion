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
  type ImportOperationStorage,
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
    const first = resolveImportIdempotencyKey(storage, "json", digest);
    expect(isImportIdempotencyKey(first)).toBe(true);

    // Retry (also after a page reload: same sessionStorage) keeps the key.
    expect(resolveImportIdempotencyKey(storage, "json", digest)).toBe(first);
    expect(readPendingImportOperation(storage)).toEqual({
      idempotencyKey: first,
      format: "json",
      contentDigest: digest,
    });

    // Different content or format is a different operation with a new key.
    const otherDigest = await computeImportContentDigest("json", '{"a":2}');
    const second = resolveImportIdempotencyKey(storage, "json", otherDigest);
    expect(second).not.toBe(first);
    const yamlDigest = await computeImportContentDigest("yaml", '{"a":2}');
    const third = resolveImportIdempotencyKey(storage, "yaml", yamlDigest);
    expect(third).not.toBe(second);
    expect(readPendingImportOperation(storage)?.idempotencyKey).toBe(third);
  });

  it("closes the operation once the final result is received so a new upload gets a new key", async () => {
    const storage = memoryStorage();
    const digest = await computeImportContentDigest("json", '{"a":1}');
    const first = resolveImportIdempotencyKey(storage, "json", digest);
    clearPendingImportOperation(storage);
    expect(readPendingImportOperation(storage)).toBeNull();
    expect(storage.data.size).toBe(0);

    // A new intentional Apply of the same file is a separate operation.
    const second = resolveImportIdempotencyKey(storage, "json", digest);
    expect(second).not.toBe(first);
    expect(isImportIdempotencyKey(second)).toBe(true);
  });

  it("ignores corrupted or malformed stored state and tolerates unavailable storage", async () => {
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
    const fresh = resolveImportIdempotencyKey(storage, "json", digest);
    expect(readPendingImportOperation(storage)?.idempotencyKey).toBe(fresh);

    // Null storage (SSR / storage unavailable) still yields a usable key.
    const noStorageKey = resolveImportIdempotencyKey(null, "json", digest);
    expect(isImportIdempotencyKey(noStorageKey)).toBe(true);
    expect(readPendingImportOperation(null)).toBeNull();
    expect(() =>
      writePendingImportOperation(null, {
        idempotencyKey: noStorageKey,
        format: "json",
        contentDigest: digest,
      }),
    ).not.toThrow();
    expect(() => clearPendingImportOperation(null)).not.toThrow();
  });

  it("treats throwing storage operations as unavailable", async () => {
    const throwing: ImportOperationStorage = {
      getItem: () => {
        throw new Error("storage disabled");
      },
      setItem: () => {
        throw new Error("storage disabled");
      },
      removeItem: () => {
        throw new Error("storage disabled");
      },
    };
    expect(readPendingImportOperation(throwing)).toBeNull();
    const digest = await computeImportContentDigest("json", "{}");
    const key = resolveImportIdempotencyKey(throwing, "json", digest);
    expect(isImportIdempotencyKey(key)).toBe(true);
    expect(() => clearPendingImportOperation(throwing)).not.toThrow();
  });
});
