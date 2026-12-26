import { describe, expect, it } from "vitest";
import type { ClaimImportReport } from "@stalcraft/core";
import {
  IMPORT_APPLY_NETWORK_ERROR_MESSAGE,
  IMPORT_APPLY_PATH,
  IMPORT_APPLY_PENDING_CONFLICT_MESSAGE,
  IMPORT_APPLY_PENDING_CORRUPTED_MESSAGE,
  IMPORT_APPLY_STORAGE_UNAVAILABLE_MESSAGE,
  INITIAL_IMPORT_APPLY_FLOW_STATE,
  runImportApplyFlow,
} from "../../lib/imports/apply-flow.ts";
import {
  IMPORT_PENDING_OPERATION_STORAGE_KEY,
  inspectPendingImportOperation,
  isImportIdempotencyKey,
  readPendingImportOperation,
  type ImportOperationStorage,
} from "../../lib/imports/idempotency.ts";

function memoryStorage(): ImportOperationStorage & {
  readonly data: Map<string, string>;
  readonly removedKeys: string[];
} {
  const data = new Map<string, string>();
  const removedKeys: string[] = [];
  return {
    data,
    removedKeys,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      removedKeys.push(key);
      data.delete(key);
    },
  };
}

function applyReport(): ClaimImportReport {
  return {
    mode: "apply",
    total: 1,
    succeeded: 1,
    failed: 0,
    notProcessed: 0,
    aborted: false,
    rows: [
      {
        rowNumber: 1,
        claimKey: "fixture.apply.one",
        status: "success",
        claimId: "0199f0a0-0000-7000-8000-000000009901",
        issues: [],
      },
    ],
  };
}

function previewReport(): ClaimImportReport {
  return {
    mode: "preview",
    total: 1,
    succeeded: 1,
    failed: 0,
    notProcessed: 0,
    aborted: false,
    rows: [
      {
        rowNumber: 1,
        claimKey: "fixture.apply.one",
        status: "success",
        claimId: null,
        issues: [],
      },
    ],
  };
}

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): {
  readonly fetchImpl: typeof fetch;
  readonly calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init ?? {});
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function sentKey(call: FetchCall): string {
  const body: unknown = JSON.parse(String(call.init?.body ?? ""));
  const record = body as Record<string, unknown>;
  expect(record.format).toBe("json");
  expect(typeof record.content).toBe("string");
  expect(typeof record.idempotencyKey).toBe("string");
  expect(isImportIdempotencyKey(record.idempotencyKey)).toBe(true);
  return record.idempotencyKey as string;
}

const CONTENT = '{"schemaVersion":1,"kind":"claims","records":[]}';
const OTHER_CONTENT = '{"schemaVersion":1,"kind":"claims","records":[{"claimKey":"other"}]}';

describe("imports Apply flow (unit)", () => {
  it("sends Apply with a persisted key, closes the operation on the final report and gives the next intent a new UUID", async () => {
    const storage = memoryStorage();
    const { fetchImpl, calls } = fakeFetch(
      () => new Response(JSON.stringify(applyReport()), { status: 200 }),
    );
    const first = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl,
    });
    expect(first.kind).toBe("report");
    if (first.kind !== "report") {
      throw new Error("expected a final report");
    }
    expect(first.report).toEqual(applyReport());
    expect(first.state).toEqual({ pending: null, forceNew: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(IMPORT_APPLY_PATH);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.headers).toMatchObject({ "x-csrf-token": "csrf-token-fixture" });
    const firstKey = sentKey(calls[0]!);
    // Final report closes the pending operation.
    expect(readPendingImportOperation(storage)).toBeNull();
    expect(storage.data.size).toBe(0);

    // A new intentional import of the same file is a separate operation.
    const second = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: first.state,
      fetchImpl,
    });
    expect(second.kind).toBe("report");
    expect(calls).toHaveLength(2);
    const secondKey = sentKey(calls[1]!);
    expect(secondKey).not.toBe(firstKey);
  });

  it("does not send Apply when the key cannot be saved (null storage, getItem or setItem throws)", async () => {
    const digest = "a".repeat(64);
    const memory = memoryStorage();
    const cases: Array<{
      readonly label: string;
      readonly storage: ImportOperationStorage | null;
    }> = [
      { label: "storage === null", storage: null },
      {
        label: "getItem throws",
        storage: {
          getItem: () => {
            throw new Error("storage disabled");
          },
          setItem: memory.setItem,
          removeItem: memory.removeItem,
        },
      },
      {
        label: "setItem throws",
        storage: {
          getItem: memory.getItem,
          setItem: () => {
            throw new Error("QuotaExceededError");
          },
          removeItem: memory.removeItem,
        },
      },
      {
        label: "setItem silently drops the value",
        storage: {
          getItem: () => null,
          setItem: () => {},
          removeItem: () => {},
        },
      },
    ];

    for (const { label, storage } of cases) {
      const { fetchImpl, calls } = fakeFetch(
        () => new Response(JSON.stringify(applyReport()), { status: 200 }),
      );
      const outcome = await runImportApplyFlow({
        storage,
        format: "json",
        content: CONTENT,
        csrfToken: "csrf-token-fixture",
        state: INITIAL_IMPORT_APPLY_FLOW_STATE,
        fetchImpl,
      });
      expect(outcome.kind, label).toBe("not_sent");
      if (outcome.kind === "not_sent") {
        expect(outcome.message, label).toBe(IMPORT_APPLY_STORAGE_UNAVAILABLE_MESSAGE);
        expect(outcome.message, label).toContain("Импорт не отправлен");
        expect(outcome.message, label).toContain("sessionStorage");
        expect(outcome.message, label).not.toContain("перезагрузки страницы не создаёт");
      }
      expect(calls, label).toHaveLength(0);
      expect(outcome.state, label).toEqual(INITIAL_IMPORT_APPLY_FLOW_STATE);
    }

    // Even a matching in-memory pending operation cannot bypass fail-closed storage.
    const pending = {
      idempotencyKey: "0199f0a0-0000-7000-8000-000000009902",
      format: "json" as const,
      contentDigest: digest,
    };
    const { fetchImpl, calls } = fakeFetch(
      () => new Response(JSON.stringify(applyReport()), { status: 200 }),
    );
    const withMemory = await runImportApplyFlow({
      storage: null,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: { pending, forceNew: false },
      fetchImpl,
    });
    expect(withMemory.kind).toBe("not_sent");
    expect(calls).toHaveLength(0);
  });

  it("reuses the same idempotency key on a retry after a network error in the same tab", async () => {
    const storage = memoryStorage();
    let attempts = 0;
    const { fetchImpl, calls } = fakeFetch(() => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("network down");
      }
      return new Response(JSON.stringify(applyReport()), { status: 200 });
    });
    const first = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl,
    });
    expect(first.kind).toBe("network_error");
    if (first.kind === "network_error") {
      expect(first.message).toBe(IMPORT_APPLY_NETWORK_ERROR_MESSAGE);
    }
    expect(first.state.pending).not.toBeNull();
    const firstKey = first.state.pending?.idempotencyKey;
    expect(isImportIdempotencyKey(firstKey)).toBe(true);
    // The pending key is still durably stored for the retry.
    expect(readPendingImportOperation(storage)?.idempotencyKey).toBe(firstKey);

    const retry = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: first.state,
      fetchImpl,
    });
    expect(retry.kind).toBe("report");
    expect(calls).toHaveLength(2);
    expect(sentKey(calls[0]!)).toBe(firstKey);
    expect(sentKey(calls[1]!)).toBe(firstKey);
    expect(retry.state).toEqual({ pending: null, forceNew: false });
    expect(readPendingImportOperation(storage)).toBeNull();
  });

  it("reuses the previous UUID after a reload, rejects another file first and never duplicates claims", async () => {
    const storage = memoryStorage();
    const firstFetch = fakeFetch(() => {
      throw new Error("network down");
    });
    const first = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl: firstFetch.fetchImpl,
    });
    expect(first.kind).toBe("network_error");
    const firstKey = sentKey(firstFetch.calls[0]!);
    const rawPending = storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY);
    expect(readPendingImportOperation(storage)?.idempotencyKey).toBe(firstKey);

    // Simulate a page reload: fresh in-memory state, same sessionStorage.
    // Choosing another file must be rejected without a request or a write.
    const rejectedFetch = fakeFetch(
      () => new Response(JSON.stringify(applyReport()), { status: 200 }),
    );
    const otherFileAfterReload = await runImportApplyFlow({
      storage,
      format: "json",
      content: OTHER_CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl: rejectedFetch.fetchImpl,
    });
    expect(otherFileAfterReload.kind).toBe("not_sent");
    if (otherFileAfterReload.kind === "not_sent") {
      expect(otherFileAfterReload.message).toBe(IMPORT_APPLY_PENDING_CONFLICT_MESSAGE);
    }
    expect(rejectedFetch.calls).toHaveLength(0);
    expect(storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY)).toBe(rawPending);

    // Re-selecting the original file after reload verifies the digest and
    // restores the stored UUID.
    const reloadedFetch = fakeFetch(
      () => new Response(JSON.stringify(applyReport()), { status: 200 }),
    );
    const afterReload = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl: reloadedFetch.fetchImpl,
    });
    expect(afterReload.kind).toBe("report");
    expect(reloadedFetch.calls).toHaveLength(1);
    expect(sentKey(reloadedFetch.calls[0]!)).toBe(firstKey);
    expect(readPendingImportOperation(storage)).toBeNull();
  });

  it("keeps the same key after a retryable 503 operation_pending and succeeds on retry", async () => {
    const storage = memoryStorage();
    let attempts = 0;
    const { fetchImpl, calls } = fakeFetch(() => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(
          JSON.stringify({
            error: "operation_pending",
            issues: [
              {
                path: "idempotencyKey",
                code: "operation_pending",
                message: "The import operation result is not confirmed yet.",
              },
            ],
          }),
          { status: 503 },
        );
      }
      return new Response(JSON.stringify(applyReport()), { status: 200 });
    });
    const first = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl,
    });
    expect(first.kind).toBe("error");
    if (first.kind === "error") {
      expect(first.status).toBe(503);
    }
    const firstKey = sentKey(calls[0]!);
    // The pending operation stays stored and is reused on retry.
    expect(readPendingImportOperation(storage)?.idempotencyKey).toBe(firstKey);
    expect(first.state.pending?.idempotencyKey).toBe(firstKey);

    const retry = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: first.state,
      fetchImpl,
    });
    expect(retry.kind).toBe("report");
    expect(sentKey(calls[1]!)).toBe(firstKey);
    expect(readPendingImportOperation(storage)).toBeNull();
  });

  it("closes the operation on 409 conflict and uses a new key for a fresh attempt", async () => {
    const storage = memoryStorage();
    let attempts = 0;
    const { fetchImpl, calls } = fakeFetch(() => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: "idempotency_conflict", issues: [] }), {
          status: 409,
        });
      }
      return new Response(JSON.stringify(applyReport()), { status: 200 });
    });
    const conflict = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl,
    });
    expect(conflict.kind).toBe("conflict");
    expect(conflict.state).toEqual({ pending: null, forceNew: false });
    expect(readPendingImportOperation(storage)).toBeNull();
    const firstKey = sentKey(calls[0]!);

    const fresh = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: conflict.state,
      fetchImpl,
    });
    expect(fresh.kind).toBe("report");
    expect(sentKey(calls[1]!)).not.toBe(firstKey);
  });

  it("keeps the pending UUID after a network error, 500 or 503, rejects another file, and retries the original with the same key", async () => {
    const failureModes = ["network", "500", "503"] as const;
    for (const mode of failureModes) {
      const storage = memoryStorage();
      let fail = true;
      const { fetchImpl, calls } = fakeFetch(() => {
        if (!fail) {
          return new Response(JSON.stringify(applyReport()), { status: 200 });
        }
        if (mode === "network") {
          throw new Error("network down");
        }
        return new Response(
          JSON.stringify(
            mode === "503"
              ? {
                  error: "operation_pending",
                  issues: [
                    {
                      path: "idempotencyKey",
                      code: "operation_pending",
                      message: "The import operation result is not confirmed yet.",
                    },
                  ],
                }
              : { error: "internal", issues: [] },
          ),
          { status: mode === "503" ? 503 : 500 },
        );
      });

      const first = await runImportApplyFlow({
        storage,
        format: "json",
        content: CONTENT,
        csrfToken: "csrf-token-fixture",
        state: INITIAL_IMPORT_APPLY_FLOW_STATE,
        fetchImpl,
      });
      expect(first.kind, mode).not.toBe("report");
      const firstKey = sentKey(calls[0]!);
      expect(isImportIdempotencyKey(firstKey), mode).toBe(true);
      const rawPending = storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY);
      expect(rawPending, mode).toBeDefined();
      expect(readPendingImportOperation(storage)?.idempotencyKey, mode).toBe(firstKey);
      expect(first.state.pending?.idempotencyKey, mode).toBe(firstKey);

      // Another file/format while unconfirmed is rejected before any request
      // and never replaces the stored key or digest.
      const rejected = await runImportApplyFlow({
        storage,
        format: "json",
        content: OTHER_CONTENT,
        csrfToken: "csrf-token-fixture",
        state: first.state,
        fetchImpl,
      });
      expect(rejected.kind, mode).toBe("not_sent");
      if (rejected.kind === "not_sent") {
        expect(rejected.message, mode).toBe(IMPORT_APPLY_PENDING_CONFLICT_MESSAGE);
      }
      expect(calls, mode).toHaveLength(1);
      expect(storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY), mode).toBe(rawPending);
      expect(rejected.state.pending?.idempotencyKey, mode).toBe(firstKey);

      // Retrying the original file reuses the same UUID and closes the op.
      fail = false;
      const retry = await runImportApplyFlow({
        storage,
        format: "json",
        content: CONTENT,
        csrfToken: "csrf-token-fixture",
        state: rejected.state,
        fetchImpl,
      });
      expect(retry.kind, mode).toBe("report");
      expect(calls, mode).toHaveLength(2);
      expect(sentKey(calls[1]!), mode).toBe(firstKey);
      expect(readPendingImportOperation(storage), mode).toBeNull();
      expect(retry.state, mode).toEqual({ pending: null, forceNew: false });
    }
  });

  it("refuses to send Apply when the stored pending record is corrupted and leaves it untouched", async () => {
    const storage = memoryStorage();
    const corrupted = "{ not valid pending json";
    storage.setItem(IMPORT_PENDING_OPERATION_STORAGE_KEY, corrupted);
    const { fetchImpl, calls } = fakeFetch(
      () => new Response(JSON.stringify(applyReport()), { status: 200 }),
    );
    const outcome = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl,
    });
    expect(outcome.kind).toBe("not_sent");
    if (outcome.kind === "not_sent") {
      expect(outcome.message).toBe(IMPORT_APPLY_PENDING_CORRUPTED_MESSAGE);
    }
    expect(calls).toHaveLength(0);
    expect(storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY)).toBe(corrupted);
    expect(outcome.state).toEqual(INITIAL_IMPORT_APPLY_FLOW_STATE);
  });

  it("does not send Apply when the stored key cannot be confirmed by reading it back", async () => {
    const storage = memoryStorage();
    const readbackMismatch: ImportOperationStorage = {
      getItem: storage.getItem,
      setItem: (key, value) => {
        // Store a damaged value: the write was not confirmed by readback.
        storage.setItem(key, value.slice(0, -1));
      },
      removeItem: storage.removeItem,
    };
    const { fetchImpl, calls } = fakeFetch(
      () => new Response(JSON.stringify(applyReport()), { status: 200 }),
    );
    const outcome = await runImportApplyFlow({
      storage: readbackMismatch,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl,
    });
    expect(outcome.kind).toBe("not_sent");
    if (outcome.kind === "not_sent") {
      expect(outcome.message).toBe(IMPORT_APPLY_STORAGE_UNAVAILABLE_MESSAGE);
    }
    expect(calls).toHaveLength(0);
    expect(inspectPendingImportOperation(storage)).toEqual({ kind: "corrupted" });
    expect(outcome.state).toEqual(INITIAL_IMPORT_APPLY_FLOW_STATE);
  });

  it("forces a new key after a finished operation whose storage cleanup failed", async () => {
    const memory = memoryStorage();
    const storage: ImportOperationStorage = {
      getItem: memory.getItem,
      setItem: memory.setItem,
      removeItem: () => {
        throw new Error("storage disabled");
      },
    };
    const { fetchImpl, calls } = fakeFetch(
      () => new Response(JSON.stringify(applyReport()), { status: 200 }),
    );
    const first = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl,
    });
    expect(first.kind).toBe("report");
    // Cleanup could not be verified, so the next intent must force a new key
    // instead of silently replaying the completed operation.
    expect(first.state).toEqual({ pending: null, forceNew: true });
    expect(memory.data.has(IMPORT_PENDING_OPERATION_STORAGE_KEY)).toBe(true);

    const second = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: first.state,
      fetchImpl,
    });
    expect(second.kind).toBe("report");
    expect(sentKey(calls[1]!)).not.toBe(sentKey(calls[0]!));
  });

  it("A. keeps the pending operation and UUID on HTTP 200 with a Preview-shaped report", async () => {
    const storage = memoryStorage();
    let attempts = 0;
    const { fetchImpl, calls } = fakeFetch(() => {
      attempts += 1;
      return new Response(JSON.stringify(attempts === 1 ? previewReport() : applyReport()), {
        status: 200,
      });
    });

    const first = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl,
    });
    expect(first.kind).toBe("error");
    if (first.kind === "error") {
      expect(first.status).toBe(200);
      expect(first.body).toEqual(previewReport());
    }
    const firstKey = sentKey(calls[0]!);
    const rawPending = storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY);
    const pending = readPendingImportOperation(storage);
    expect(rawPending).toBeDefined();
    expect(pending?.idempotencyKey).toBe(firstKey);
    expect(storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY)).toBe(rawPending);
    expect(inspectPendingImportOperation(storage)).toEqual({ kind: "pending", pending });
    expect(storage.removedKeys).toHaveLength(0);
    expect(first.state).toEqual({ pending, forceNew: false });

    // The pending operation is still active: the next Apply of the same file
    // sends the same UUID and only a real Apply report closes it.
    const retry = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: first.state,
      fetchImpl,
    });
    expect(retry.kind).toBe("report");
    if (retry.kind === "report") {
      expect(retry.report.mode).toBe("apply");
      expect(retry.report).toEqual(applyReport());
    }
    expect(calls).toHaveLength(2);
    expect(sentKey(calls[1]!)).toBe(firstKey);
    expect(storage.removedKeys).toEqual([IMPORT_PENDING_OPERATION_STORAGE_KEY]);
    expect(readPendingImportOperation(storage)).toBeNull();
  });

  it("B. keeps the pending operation and UUID on HTTP 409 with a different error code", async () => {
    const storage = memoryStorage();
    let attempts = 0;
    const { fetchImpl, calls } = fakeFetch(() => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: "internal" }), { status: 409 });
      }
      return new Response(JSON.stringify(applyReport()), { status: 200 });
    });

    const first = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl,
    });
    expect(first.kind).toBe("error");
    if (first.kind === "error") {
      expect(first.status).toBe(409);
      expect(first.body).toEqual({ error: "internal" });
    }
    const firstKey = sentKey(calls[0]!);
    const rawPending = storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY);
    const pending = readPendingImportOperation(storage);
    expect(pending?.idempotencyKey).toBe(firstKey);
    expect(storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY)).toBe(rawPending);
    expect(storage.removedKeys).toHaveLength(0);
    expect(first.state).toEqual({ pending, forceNew: false });

    const retry = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: first.state,
      fetchImpl,
    });
    expect(retry.kind).toBe("report");
    expect(calls).toHaveLength(2);
    expect(sentKey(calls[1]!)).toBe(firstKey);
  });

  it("C. keeps the pending operation and UUID on HTTP 409 with empty or invalid JSON", async () => {
    for (const body of ["", "{not valid json"]) {
      const storage = memoryStorage();
      let attempts = 0;
      const { fetchImpl, calls } = fakeFetch(() => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(body, { status: 409 });
        }
        return new Response(JSON.stringify(applyReport()), { status: 200 });
      });

      const first = await runImportApplyFlow({
        storage,
        format: "json",
        content: CONTENT,
        csrfToken: "csrf-token-fixture",
        state: INITIAL_IMPORT_APPLY_FLOW_STATE,
        fetchImpl,
      });
      expect(first.kind, body).toBe("error");
      if (first.kind === "error") {
        expect(first.status, body).toBe(409);
        expect(first.body, body).toBeNull();
      }
      const firstKey = sentKey(calls[0]!);
      const rawPending = storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY);
      const pending = readPendingImportOperation(storage);
      expect(pending?.idempotencyKey, body).toBe(firstKey);
      expect(storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY), body).toBe(rawPending);
      expect(storage.removedKeys, body).toHaveLength(0);
      expect(first.state, body).toEqual({ pending, forceNew: false });

      const retry = await runImportApplyFlow({
        storage,
        format: "json",
        content: CONTENT,
        csrfToken: "csrf-token-fixture",
        state: first.state,
        fetchImpl,
      });
      expect(retry.kind, body).toBe("report");
      expect(calls, body).toHaveLength(2);
      expect(sentKey(calls[1]!), body).toBe(firstKey);
      expect(readPendingImportOperation(storage), body).toBeNull();
    }
  });

  it("D. clears the pending operation only on HTTP 409 with the confirmed idempotency_conflict error", async () => {
    const storage = memoryStorage();
    let attempts = 0;
    const { fetchImpl, calls } = fakeFetch(() => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: "idempotency_conflict", issues: [] }), {
          status: 409,
        });
      }
      return new Response(JSON.stringify(applyReport()), { status: 200 });
    });

    const conflict = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl,
    });
    expect(conflict.kind).toBe("conflict");
    expect(conflict.state).toEqual({ pending: null, forceNew: false });
    expect(storage.removedKeys).toEqual([IMPORT_PENDING_OPERATION_STORAGE_KEY]);
    expect(readPendingImportOperation(storage)).toBeNull();
    const firstKey = sentKey(calls[0]!);

    const fresh = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: conflict.state,
      fetchImpl,
    });
    expect(fresh.kind).toBe("report");
    expect(calls).toHaveLength(2);
    expect(sentKey(calls[1]!)).not.toBe(firstKey);
  });

  it("E. clears the pending operation only after HTTP 200 with a structurally valid Apply report", async () => {
    const storage = memoryStorage();
    let attempts = 0;
    const { fetchImpl, calls } = fakeFetch(() => {
      attempts += 1;
      if (attempts === 1) {
        // Structurally incomplete report: not a terminal Apply result.
        return new Response(JSON.stringify({ mode: "apply", total: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify(applyReport()), { status: 200 });
    });

    const first = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: INITIAL_IMPORT_APPLY_FLOW_STATE,
      fetchImpl,
    });
    expect(first.kind).toBe("error");
    if (first.kind === "error") {
      expect(first.status).toBe(200);
    }
    const firstKey = sentKey(calls[0]!);
    const rawPending = storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY);
    const pending = readPendingImportOperation(storage);
    expect(pending?.idempotencyKey).toBe(firstKey);
    expect(storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY)).toBe(rawPending);
    expect(storage.removedKeys).toHaveLength(0);
    expect(first.state).toEqual({ pending, forceNew: false });

    const accepted = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: first.state,
      fetchImpl,
    });
    expect(accepted.kind).toBe("report");
    if (accepted.kind === "report") {
      expect(accepted.report.mode).toBe("apply");
      expect(accepted.report).toEqual(applyReport());
    }
    expect(calls).toHaveLength(2);
    expect(sentKey(calls[1]!)).toBe(firstKey);
    expect(storage.removedKeys).toEqual([IMPORT_PENDING_OPERATION_STORAGE_KEY]);
    expect(readPendingImportOperation(storage)).toBeNull();
    expect(accepted.state).toEqual({ pending: null, forceNew: false });

    const fresh = await runImportApplyFlow({
      storage,
      format: "json",
      content: CONTENT,
      csrfToken: "csrf-token-fixture",
      state: accepted.state,
      fetchImpl,
    });
    expect(fresh.kind).toBe("report");
    expect(calls).toHaveLength(3);
    expect(sentKey(calls[2]!)).not.toBe(firstKey);
  });

  it(
    "keeps the pending UUID when a 2xx Apply report violates row or totals invariants",
    async () => {
      const malformedReports: Array<{ readonly name: string; readonly report: unknown }> = [];
      const addMalformed = (
        name: string,
        mutate: (report: Record<string, unknown>) => void,
      ) => {
        const report = JSON.parse(JSON.stringify(applyReport())) as Record<string, unknown>;
        mutate(report);
        malformedReports.push({ name, report });
      };
      const firstRow = (report: Record<string, unknown>) =>
        (report.rows as Array<Record<string, unknown>>)[0]!;

      addMalformed("null row", (report) => {
        report.rows = [null];
      });
      addMalformed("empty row", (report) => {
        report.rows = [{}];
      });
      addMalformed("negative total", (report) => {
        report.failed = -1;
      });
      addMalformed("fractional total", (report) => {
        report.total = 1.5;
      });
      addMalformed("totals do not match rows", (report) => {
        report.total = 2;
      });
      addMalformed("status totals do not match rows", (report) => {
        report.succeeded = 0;
      });
      addMalformed("row numbers are not sequential", (report) => {
        firstRow(report).rowNumber = 2;
      });
      addMalformed("unknown row status", (report) => {
        firstRow(report).status = "pending";
      });
      addMalformed("claim key has the wrong type", (report) => {
        firstRow(report).claimKey = 42;
      });
      addMalformed("issue has the wrong shape", (report) => {
        firstRow(report).issues = [null];
      });
      addMalformed("success row contains issues", (report) => {
        firstRow(report).issues = [{ path: "", code: "unexpected", message: "Unexpected." }];
      });
      addMalformed("success row has no claim UUID", (report) => {
        firstRow(report).claimId = null;
      });
      addMalformed("success row has malformed claim UUID", (report) => {
        firstRow(report).claimId = "not-a-uuid";
      });
      addMalformed("failed row has no issue", (report) => {
        report.succeeded = 0;
        report.failed = 1;
        firstRow(report).status = "failed";
        firstRow(report).claimId = null;
        firstRow(report).issues = [];
      });

      for (const { name, report } of malformedReports) {
        const storage = memoryStorage();
        let attempts = 0;
        const { fetchImpl, calls } = fakeFetch(() => {
          attempts += 1;
          return new Response(
            JSON.stringify(attempts === 1 ? report : applyReport()),
            { status: 200 },
          );
        });

        const first = await runImportApplyFlow({
          storage,
          format: "json",
          content: CONTENT,
          csrfToken: "csrf-token-fixture",
          state: INITIAL_IMPORT_APPLY_FLOW_STATE,
          fetchImpl,
        });

        expect(first.kind, name).toBe("error");
        if (first.kind === "error") {
          expect(first.status, name).toBe(200);
        }
        const firstKey = sentKey(calls[0]!);
        const rawPending = storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY);
        const pending = readPendingImportOperation(storage);
        expect(pending?.idempotencyKey, name).toBe(firstKey);
        expect(rawPending, name).toBeDefined();
        expect(storage.data.get(IMPORT_PENDING_OPERATION_STORAGE_KEY), name).toBe(rawPending);
        expect(storage.removedKeys, name).toHaveLength(0);
        expect(first.state, name).toEqual({ pending, forceNew: false });

        const retry = await runImportApplyFlow({
          storage,
          format: "json",
          content: CONTENT,
          csrfToken: "csrf-token-fixture",
          state: first.state,
          fetchImpl,
        });
        expect(retry.kind, name).toBe("report");
        expect(calls, name).toHaveLength(2);
        expect(sentKey(calls[1]!), name).toBe(firstKey);
        expect(storage.removedKeys, name).toEqual([IMPORT_PENDING_OPERATION_STORAGE_KEY]);
        expect(readPendingImportOperation(storage), name).toBeNull();
      }
    },
  );
});
