import type { ClaimImportFormat } from "@stalcraft/core";

/**
 * Client-side idempotency helpers for the owner imports UI (T-204).
 *
 * One Apply intent gets one random UUID idempotency key. The key is kept in
 * `sessionStorage` together with the format and a SHA-256 digest of the file
 * text, so a retry after a lost response or a page reload reuses the same key
 * and the server returns the stored report instead of importing again. Once
 * the final Apply report is received the pending operation is closed (removed)
 * and a new intentional Apply of the same file generates a new key.
 *
 * Persistence is fail-closed: resolving a key only succeeds after the pending
 * operation was written to `sessionStorage` and read back successfully. When
 * storage is unavailable or throws, no key is handed out and the UI must not
 * send an Apply request (it could not be retried safely without duplicates).
 *
 * The digest mirrors the server formula: sha256(`${format}\n${content}`).
 */

export const IMPORT_PENDING_OPERATION_STORAGE_KEY = "stalcraft.imports.pendingApplyOperation.v1";

export interface PendingImportOperation {
  readonly idempotencyKey: string;
  readonly format: ClaimImportFormat;
  readonly contentDigest: string;
}

export type ImportOperationStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface ResolveImportIdempotencyKeyOptions {
  /**
   * Pending operation kept in memory by the current tab (for example in a
   * React ref). Used so a retry after a network error always reuses the same
   * key even if storage was cleared or changed mid-flight; it never replaces
   * durable storage: the candidate is still persisted and verified before use.
   */
  readonly inMemoryPending?: PendingImportOperation | null;
  /**
   * Ignores any matching pending operation and creates a new key. Used after
   * a finished operation whose storage cleanup could not be verified.
   */
  readonly forceNew?: boolean;
}

export type ImportIdempotencyResolution =
  | {
      readonly ok: true;
      readonly idempotencyKey: string;
      readonly pending: PendingImportOperation;
    }
  | { readonly ok: false; readonly error: "storage_unavailable" };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export function isImportIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function createImportIdempotencyKey(): string {
  return crypto.randomUUID();
}

export async function computeImportContentDigest(
  format: ClaimImportFormat,
  content: string,
): Promise<string> {
  const data = new TextEncoder().encode(`${format}\n${content}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isPendingImportOperation(value: unknown): value is PendingImportOperation {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    isImportIdempotencyKey(candidate.idempotencyKey) &&
    (candidate.format === "json" || candidate.format === "yaml") &&
    typeof candidate.contentDigest === "string" &&
    DIGEST_PATTERN.test(candidate.contentDigest)
  );
}

function parsePendingImportOperation(raw: string | null): PendingImportOperation | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPendingImportOperation(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readRawPending(
  storage: ImportOperationStorage,
): { readonly ok: true; readonly raw: string | null } | { readonly ok: false } {
  try {
    return { ok: true, raw: storage.getItem(IMPORT_PENDING_OPERATION_STORAGE_KEY) };
  } catch {
    return { ok: false };
  }
}

function persistPending(storage: ImportOperationStorage, pending: PendingImportOperation): boolean {
  const serialized = JSON.stringify(pending);
  try {
    storage.setItem(IMPORT_PENDING_OPERATION_STORAGE_KEY, serialized);
    // Verify that the write really took effect: a silent no-op or a storage
    // that drops the value is treated as unavailable (fail-closed).
    return storage.getItem(IMPORT_PENDING_OPERATION_STORAGE_KEY) === serialized;
  } catch {
    return false;
  }
}

/** Returns `window.sessionStorage` when available; never throws. */
export function getImportOperationStorage(): ImportOperationStorage | null {
  try {
    if (typeof window === "undefined") {
      return null;
    }
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** Tolerant read used for display/cleanup; returns `null` on any storage error. */
export function readPendingImportOperation(
  storage: ImportOperationStorage | null,
): PendingImportOperation | null {
  if (storage === null) {
    return null;
  }
  const raw = readRawPending(storage);
  if (!raw.ok) {
    return null;
  }
  return parsePendingImportOperation(raw.raw);
}

/**
 * Persists the pending operation. Returns `true` only when `setItem` did not
 * throw and the value was read back identically; `false` means the operation
 * must not be considered saved.
 */
export function writePendingImportOperation(
  storage: ImportOperationStorage | null,
  pending: PendingImportOperation,
): boolean {
  if (storage === null) {
    return false;
  }
  return persistPending(storage, pending);
}

/**
 * Removes the pending operation. Returns `true` only when the storage confirms
 * the key is gone; `false` means cleanup could not be verified.
 */
export function clearPendingImportOperation(storage: ImportOperationStorage | null): boolean {
  if (storage === null) {
    return false;
  }
  try {
    storage.removeItem(IMPORT_PENDING_OPERATION_STORAGE_KEY);
    return storage.getItem(IMPORT_PENDING_OPERATION_STORAGE_KEY) === null;
  } catch {
    return false;
  }
}

function matchesIntent(
  pending: PendingImportOperation | null,
  format: ClaimImportFormat,
  contentDigest: string,
): pending is PendingImportOperation {
  return pending !== null && pending.format === format && pending.contentDigest === contentDigest;
}

/**
 * Returns the idempotency key of the pending operation for this exact
 * format + file content, or creates and persists a new one. A different file
 * (different digest) or a different format starts a new operation with a new
 * key; the previous pending operation is replaced.
 *
 * Fail-closed: when storage is missing, `getItem`/`setItem` throws, or the
 * write cannot be verified by reading it back, the function returns
 * `{ ok: false, error: "storage_unavailable" }` and never hands out a key that
 * could silently start a new operation on retry.
 */
export function resolveImportIdempotencyKey(
  storage: ImportOperationStorage | null,
  format: ClaimImportFormat,
  contentDigest: string,
  options: ResolveImportIdempotencyKeyOptions = {},
): ImportIdempotencyResolution {
  if (storage === null) {
    return { ok: false, error: "storage_unavailable" };
  }
  const raw = readRawPending(storage);
  if (!raw.ok) {
    return { ok: false, error: "storage_unavailable" };
  }
  const stored = parsePendingImportOperation(raw.raw);
  const inMemory = options.inMemoryPending ?? null;

  if (options.forceNew !== true) {
    // Prefer the in-memory pending operation of this tab so a same-tab retry
    // after a network error keeps its key even if storage lost the value.
    const candidate = matchesIntent(inMemory, format, contentDigest)
      ? inMemory
      : matchesIntent(stored, format, contentDigest)
        ? stored
        : null;
    if (candidate !== null) {
      const alreadyPersisted =
        stored !== null &&
        stored.idempotencyKey === candidate.idempotencyKey &&
        stored.format === candidate.format &&
        stored.contentDigest === candidate.contentDigest;
      if (alreadyPersisted || persistPending(storage, candidate)) {
        return { ok: true, idempotencyKey: candidate.idempotencyKey, pending: candidate };
      }
      return { ok: false, error: "storage_unavailable" };
    }
  }

  const pending: PendingImportOperation = {
    idempotencyKey: createImportIdempotencyKey(),
    format,
    contentDigest,
  };
  if (!persistPending(storage, pending)) {
    return { ok: false, error: "storage_unavailable" };
  }
  return { ok: true, idempotencyKey: pending.idempotencyKey, pending };
}
