import { describe, expect, it } from "vitest";
import type { ClaimImportReport } from "@stalcraft/core";
import {
  IMPORT_APPLY_NETWORK_ERROR_MESSAGE,
  IMPORT_APPLY_PATH,
  IMPORT_APPLY_STORAGE_UNAVAILABLE_MESSAGE,
  INITIAL_IMPORT_APPLY_FLOW_STATE,
  runImportApplyFlow,
} from "../../lib/imports/apply-flow.ts";
import {
  IMPORT_PENDING_OPERATION_STORAGE_KEY,
  isImportIdempotencyKey,
  readPendingImportOperation,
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

  it("reuses the previous UUID after a reload when sessionStorage is available", async () => {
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

    // Simulate a page reload: fresh in-memory state, same sessionStorage.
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
});
